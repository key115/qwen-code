package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.CancelManagedRuntime;
import com.alibaba.qwen.code.daemon.CreateHarnessSession;
import com.alibaba.qwen.code.daemon.DaemonApprovalMode;
import com.alibaba.qwen.code.daemon.DaemonEvent;
import com.alibaba.qwen.code.daemon.DaemonException;
import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.GetHarnessTranscript;
import com.alibaba.qwen.code.daemon.HarnessEventStream;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HarnessSessionStatus;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.HostedHarnessGenerationException;
import com.alibaba.qwen.code.daemon.HostedHarnessPlacement;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.daemon.ManagedSessionStoreConnection;
import com.alibaba.qwen.code.daemon.PromptReceipt;
import com.alibaba.qwen.code.daemon.SessionCreationOutcomeUnknownException;
import com.alibaba.qwen.code.daemon.StreamHarnessEvents;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.contracts.catalog.AgentDefinitionExtensions;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.harness.HostedHarnessRecoveryDeclinedException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.AgentDefinitionCompiler;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.model.ApiModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedActionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionStore;
import com.alibaba.qwen.code.managedagent.repository.SshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.apache.commons.lang3.StringUtils;
import org.springframework.beans.factory.annotation.Autowired;

import javax.net.ssl.SSLContext;

import java.io.InputStream;
import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Function;
import java.util.function.Supplier;

public class QwenHostedHarnessConnector implements HarnessConnector {
    private static final ObjectMapper LIFECYCLE_JSON =
            new ObjectMapper();
    private final ManagedAgentSettings settings;
    private final ManagedAgentSettings.Harness properties;
    private final ManagedAgentSettings.SessionStore sessionStore;
    private final ManagedAgentSettings.ToolPublication toolPublication;
    private final String workspaceId;
    private final AgentStateStore sessions;
    private final WorkspaceExecutionStore workspaceExecution;
    private final DaemonApprovalMode approvalMode;
    private final ManagedActionStore actions;
    private final ManagedAgentDefinitionStore definitions;
    @Autowired
    private ManagedSessionSkills sessionSkills;
    private final ManagedSessionStore resources;
    @Autowired
    private ObjectMapper extensionJson;
    @Autowired
    private ManagedExtensionRecordStore extensions;
    private final WriterCredentialPolicy credentials;
    private final SshWorkspaceStore ssh;
    /** #13753 I2: this control plane serves child Workspaces (startup checks the shape). （#13753 I2：このコントロールプレーンは子 Workspace に対応する。必要な構成は起動時に検証する。） */
    private final boolean childWorkspaces;
    private final boolean childSnapshots;
    private volatile HostedHarnessClient client;
    private HarnessDiscovery.Endpoint poolEndpoint;
    private String poolBootId;
    private SSLContext sslContext;
    private final ThreadLocal<PoolCall> poolCall = new ThreadLocal<>();

    record PoolCall(String tenantId, String sessionId, HostedHarnessPlacement placement, String writerToken,
            boolean recoveringAdmission) {
        PoolCall(String tenantId, String sessionId, HostedHarnessPlacement placement, String writerToken) {
            this(tenantId, sessionId, placement, writerToken, false);
        }
    }

    void configurePool(HarnessDiscovery.Endpoint endpoint, HostedHarnessClient negotiated,
            SSLContext tls, ManagedSessionSkills skills) {
        this.poolEndpoint = endpoint;
        this.poolBootId = negotiated.capabilities().getBootId();
        this.sslContext = tls;
        this.sessionSkills = skills;
        negotiated.onAttachmentRetirement(this::retireNotifiedAttachment);
        this.client = negotiated;
    }

    public void configureExtensionResources(ManagedExtensionRecordStore records,
            ObjectMapper json) {
        this.extensions = records;
        this.extensionJson = json;
    }

    public void configureSessionSkills(ManagedSessionSkills skills) {
        this.sessionSkills = skills;
    }

    <T> T withPlacement(PoolCall call, Supplier<T> action) {
        PoolCall previous = poolCall.get();
        poolCall.set(call);
        try {
            return action.get();
        } finally {
            if (previous == null) {
                poolCall.remove();
            } else {
                poolCall.set(previous);
            }
        }
    }

    private PoolCall placementCall(String tenantId, String sessionId) {
        if (poolEndpoint == null) {
            return null;
        }
        PoolCall call = poolCall.get();
        if (call == null || !tenantId.equals(call.tenantId()) || !sessionId.equals(call.sessionId())
                || !poolEndpoint.instanceId().equals(call.placement().getInstanceId())
                || !poolBootId.equals(call.placement().getBootId())) {
            throw new IllegalStateException("Harness operation has no matching placement");
        }
        return call;
    }

    private HostedHarnessPlacement placementDescriptor(SessionRecord session) {
        PoolCall call = placementCall(session.tenantId(), session.sessionId());
        return call == null ? null : call.placement();
    }

    private AttachmentKey attachmentKey(String tenantId, String sessionId) {
        PoolCall call = placementCall(tenantId, sessionId);
        return new AttachmentKey(tenantId, sessionId, call == null ? 0 : call.placement().getPlacementEpoch());
    }

    private volatile boolean closed;
    private final ReentrantLock clientLock = new ReentrantLock();
    // Sessions whose takeover load reported parked Runtime work that no
    // continue/cancel has been admitted for yet.
    //
    // 日本語
    // 引き継ぎの読み込みで保留中の Runtime 作業が報告され、
    // その続行またはキャンセルがまだ受理されていない Session。
    private final Set<AttachmentKey> pendingRecovery =
            ConcurrentHashMap.newKeySet();
    private final Map<AttachmentKey, HarnessSessionRef> attachments =
            new ConcurrentHashMap<>();
    // A management-only ref carries no takeover proof for ordinary recovery or cancellation.
    //
    // 日本語
    // 管理専用の参照は通常の復旧やキャンセルに必要な引き継ぎの証拠を持たない。
    private final Map<AttachmentKey, HarnessSessionRef> mcpManagementAttachments =
            new ConcurrentHashMap<>();
    // Serialize attachment opens for a Session. computeIfAbsent
    // would run the blocking Harness call under the map bin monitor, which
    // pins the caller virtual thread to its carrier on JDK 21. Entries are
    // reference-counted and dropped when their last caller leaves, so the
    // map drains with each burst instead of growing with Session churn.
    //
    // 日本語
    // 同じ Session への接続開始を直列化する。computeIfAbsent の
    // 中で同期的な Harness 呼び出しを行うと、マップのバケットのモニターを保持したままとなり、
    // JDK 21 では呼び出し元の仮想スレッドがキャリアに固定される。各エントリは
    // 参照数を数えて最後の呼び出し元が離れた時点で除去し、Session の入れ替わりに
    // 応じてマップが増え続けず、呼び出しが一段落するたびに解放されるようにする。
    private final Map<AttachmentKey, AttachmentLock> attachmentLocks =
            new ConcurrentHashMap<>();

    private <T> T withAttachmentLock(AttachmentKey key, Supplier<T> action) {
        AttachmentLock slot = attachmentLocks.compute(key, (ignored, held) -> {
            AttachmentLock next = held == null ? new AttachmentLock() : held;
            next.holders++;
            return next;
        });
        slot.lock.lock();
        try {
            return action.get();
        } finally {
            slot.lock.unlock();
            attachmentLocks.compute(key, (ignored, held) ->
                    --held.holders == 0 ? null : held);
        }
    }

    private void publishAttachment(AttachmentKey key, HarnessSessionRef ref) {
        attachments.compute(key, (ignored, held) -> {
            setRecoveryMarker(key, ref);
            return ref;
        });
    }

    // Called only while the attachment map owns this key's update.
    //
    // 日本語
    // 接続マップがこのキーの更新権を保持している間だけ呼び出す。
    private void setRecoveryMarker(AttachmentKey key, HarnessSessionRef ref) {
        if (ref.getRuntimeRecovery() != null) {
            pendingRecovery.add(key);
        } else {
            pendingRecovery.remove(key);
        }
    }

    private void removeAttachment(AttachmentKey key, HarnessSessionRef ref) {
        attachments.computeIfPresent(key, (ignored, held) -> {
            if (held != ref) {
                return held;
            }
            pendingRecovery.remove(key);
            return null;
        });
    }

    private void completeRecovery(AttachmentKey key, HarnessSessionRef ref) {
        attachments.computeIfPresent(key, (ignored, held) -> {
            if (held == ref) {
                pendingRecovery.remove(key);
            }
            return held;
        });
    }

    // The SDK client retires attachments on its own (a heartbeat's
    // definitive 404, a proven generation change). The notice carries only
    // the retired reference, while the caches are keyed by tenant, Session
    // and placement epoch, so find the keys holding that exact reference
    // and remove each under the same per-key identity rule as evictVanished:
    // a notice that arrives after a newer publication leaves it alone.
    //
    // 日本語
    // SDK クライアントが、ハートビートの明確な 404 や世代変更の
    // 確証に基づいて接続を自分で廃止する場合がある。通知に入るのは廃止済みの
    // 参照だけで、キャッシュのキーはテナント、Session、
    // 配置エポックの組み合わせである。そこでその参照を保持しているキーだけを探し、
    // evictVanished と同じキー別の同一性チェックで削除する。
    // 新しい参照の登録後に古い通知が届いても、新しい参照は残る。
    private void retireNotifiedAttachment(HarnessSessionRef ref) {
        attachments.forEach((key, held) -> {
            if (held == ref) {
                removeAttachment(key, ref);
            }
        });
        mcpManagementAttachments.forEach((key, held) -> {
            if (held == ref) {
                mcpManagementAttachments.remove(key, ref);
            }
        });
    }

    private boolean evictVanished(String tenantId, String sessionId,
            HarnessSessionRef ref, DaemonHttpException error) {
        if (error.getStatusCode() != 404 || !"hosted_session_not_found".equals(error.getErrorCode())) {
            return false;
        }
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        removeAttachment(key, ref);
        mcpManagementAttachments.remove(key, ref);
        return true;
    }

    private <T> T turnAdmission(String tenantId, String sessionId, HarnessSessionRef ref,
            Function<HarnessSessionRef, T> verb) {
        try {
            return verb.apply(ref);
        } catch (DaemonHttpException error) {
            if (evictVanished(tenantId, sessionId, ref, error)) {
                // The coordinator must consume the recovery snapshot and bind its watermark.
                //
                // 日本語
                // コーディネーターは復旧スナップショットを受け取り、その進捗位置を紐付ける必要がある。
                throw new HarnessAttachmentLostFailure(HarnessSdkValues.runtime(error));
            }
            throw error;
        }
    }

    private <T> T withAttachment(String tenantId, String sessionId,
            Supplier<HarnessSessionRef> resolve, Function<HarnessSessionRef, T> verb) {
        return withAttachment(tenantId, sessionId, false, resolve, verb);
    }

    /** Only admission verbs whose coded 404 precedes side effects may use this retry. （この再試行を使えるのは、コード付きの 404 が副作用の発生前に返る受け付け操作だけである。） */
    private <T> T withAttachment(String tenantId, String sessionId, boolean actionResponse,
            Supplier<HarnessSessionRef> resolve, Function<HarnessSessionRef, T> verb) {
        PoolCall call = placementCall(tenantId, sessionId);
        HarnessSessionRef ref = call != null && call.recoveringAdmission()
                ? passiveAdmissionAttachment(tenantId, sessionId, actionResponse) : resolve.get();
        try {
            return verb.apply(ref);
        } catch (DaemonHttpException error) {
            if (!evictVanished(tenantId, sessionId, ref, error)) {
                throw error;
            }
            if (call != null) {
                if (call.recoveringAdmission()) {
                    throw error;
                }
                // Retry outside this leaf so SQL placement and the PoolCall are selected again.
                //
                // 日本語
                // SQL の配置と PoolCall を選び直せるよう、この末端処理の外で再試行する。
                throw new HarnessAttachmentLostFailure(HarnessSdkValues.runtime(error));
            }
            return verb.apply(passiveAdmissionAttachment(tenantId, sessionId, actionResponse));
        }
    }

    private HarnessSessionRef passiveAdmissionAttachment(String tenantId, String sessionId, boolean actionResponse) {
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        return withAttachmentLock(key, () -> {
            HarnessSessionRef ref = attachments.get(key);
            if (ref == null || ref.isRecoveryCleanupOnly()) {
                doCreateOrLoad(tenantId, sessionId, true, true, actionResponse);
                ref = attachments.get(key);
            }
            return ref;
        });
    }

    public QwenHostedHarnessConnector(ManagedAgentSettings properties,
            AgentStateStore sessions, WorkspaceExecutionStore workspaceExecution) {
        this(properties, sessions, workspaceExecution, null);
    }

    public QwenHostedHarnessConnector(
            ManagedAgentSettings properties,
            AgentStateStore sessions,
            WorkspaceExecutionStore workspaceExecution,
            ManagedActionStore actions) {
        this(properties, sessions, workspaceExecution, actions, null, null);
    }

    public QwenHostedHarnessConnector(ManagedAgentSettings properties,
            AgentStateStore sessions, WorkspaceExecutionStore workspaceExecution,
            ManagedActionStore actions, ManagedAgentDefinitionStore definitions,
            ManagedSessionStore resources) {
        this(properties, sessions, workspaceExecution, actions, definitions, resources, null);
    }

    public QwenHostedHarnessConnector(ManagedAgentSettings properties,
            AgentStateStore sessions, WorkspaceExecutionStore workspaceExecution,
            ManagedActionStore actions, ManagedAgentDefinitionStore definitions,
            ManagedSessionStore resources, SshWorkspaceStore ssh) {
        this.definitions = definitions;
        this.resources = resources;
        this.settings = properties;
        this.properties = properties.getHarness();
        this.sessionStore = properties.getSessionStore();
        this.toolPublication = properties.getToolPublication();
        this.workspaceId = sessionStore.getWorkspaceId();
        this.sessions = sessions;
        this.actions = actions;
        this.workspaceExecution = workspaceExecution;
        this.credentials = new WriterCredentialPolicy(properties);
        this.ssh = ssh;
        this.childWorkspaces = properties.getRuntimeBroker().isChildWorkspacesEnabled();
        this.childSnapshots = childWorkspaces && properties.getRuntimeBroker().isChildSnapshotsEnabled();
        if (this.properties.getToken() == null
                || this.properties.getToken().isBlank()
                || this.properties.getCapabilityDigest() == null
                || this.properties.getCapabilityDigest().isBlank()) {
            throw new IllegalStateException("Enabled Hosted Harness requires"
                    + " token and capability digest");
        }
        URI baseUri = URI.create(this.properties.getBaseUrl());
        String scheme = baseUri.getScheme();
        if (scheme == null
                || !(scheme.equalsIgnoreCase("http")
                        || scheme.equalsIgnoreCase("https"))
                || baseUri.getHost() == null
                || baseUri.getUserInfo() != null
                || baseUri.getQuery() != null
                || baseUri.getFragment() != null) {
            // The credentials, query, and fragment clauses mirror the client
            // builder's rules: "localhost:4170" parses as an opaque URI and
            // the rest would only fail at the first RPC, so reject them
            // while the service is starting.
            //
            // 日本語
            // 認証情報、クエリ、フラグメントの条件はクライアントビルダーと
            // そろえる。「localhost:4170」は不透明な
            // URI として解析できてしまい、ほかの不正な指定も最初の
            // RPC まで失敗が表面化しないため、サービスの起動時に拒否する。
            throw new IllegalStateException("Enabled Hosted Harness requires"
                    + " an absolute http(s) base URL");
        }
        // The load timeout is operator-settable, so a bad value must fail
        // here: the client builder rejects it, and failing lazily inside
        // client() would surface as an endless transient retry that logs
        // only the exception class.
        //
        // 日本語
        // 読み込みタイムアウトは運用者が設定できるため、
        // 不正な値はここで拒否する。クライアントビルダーはこの値を拒否するが、
        // client() 内で遅延して失敗させると、
        // 例外クラスしかログに残さない一時エラーとして再試行が延々と続いてしまう。
        Duration loadTimeout = this.properties.getLoadTimeout();
        if (loadTimeout == null || loadTimeout.isZero()
                || loadTimeout.isNegative()) {
            throw new IllegalStateException("Enabled Hosted Harness requires"
                    + " a positive load-timeout");
        }
        if (sessionStore.isEnabled()
                && (sessionStore.getBaseUrl() == null
                        || sessionStore.getBaseUrl().isBlank()
                        || StringUtils.isBlank(workspaceId))) {
            throw new IllegalStateException("Enabled Managed Session Store"
                    + " requires base URL and Runtime workspace ID; set"
                    + " QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL and"
                    + " QWEN_MANAGED_AGENT_WORKSPACE_CWD or"
                    + " QWEN_MANAGED_AGENT_WORKSPACE_ID");
        }
        String runtimeWorkspaceId = properties.getRuntimeBroker()
                .getWorkspaceId();
        if (sessionStore.isEnabled() && StringUtils.isNotBlank(runtimeWorkspaceId)
                && !workspaceId.equals(runtimeWorkspaceId)) {
            throw new IllegalStateException("Managed Session Store and"
                    + " Runtime Broker workspace IDs must match");
        }
        Duration turnDeadline = this.properties.getTurnDeadline();
        if (turnDeadline == null
                || turnDeadline.compareTo(Duration.ofMillis(1)) < 0
                || turnDeadline.compareTo(
                        Duration.ofMillis(Integer.MAX_VALUE)) > 0) {
            throw new IllegalStateException("Hosted Harness turn deadline must"
                    + " be between 1ms and about 24.8 days; a suffix-less"
                    + " number binds as seconds, so write 3600s rather than"
                    + " 3600000");
        }
        this.approvalMode = parseApprovalMode(
                this.properties.getApprovalMode());
    }

    @Override
    public Map<String, Object> releaseOwnership(String tenantId, String sessionId,
            String operationId, long expectedPlacementEpoch) {
        PoolCall call = placementCall(tenantId, sessionId);
        if (call == null || call.placement().getPlacementEpoch() != expectedPlacementEpoch) {
            throw new IllegalStateException("Ownership release requires pool placement");
        }
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef ref = attachments.get(key);
        if (ref == null) {
            throw new IllegalStateException("Original Harness attachment is unavailable");
        }
        var receipt = client().releaseOwnership(ref, operationId, call.placement().getPlacementEpoch());
        removeAttachment(key, ref);
        return receipt;
    }

    @Override
    public boolean isAvailable() {
        return true;
    }

    @Override
    public boolean supportsFencedTitles() {
        try {
            return client().capabilities().getTitleProtocolVersion() == 1;
        } catch (DaemonException
                | IllegalStateException unavailable) {
            return false;
        }
    }

    @Override
    public boolean supportsLifecycle() {
        return supportsLifecycle(WorkspaceToolProfiles.FILES);
    }

    @Override
    public boolean supportsLifecycle(String profile) {
        try {
            if (WorkspaceToolProfiles.isExternal(profile)) {
                return isWorkspaceFilesAvailable() && supportsSavedLifecycle(profile);
            }
            // D3: ordinary files joins the v2 profiles, keeping its availability
            // gate; external-files stays on the saved v1 path above.
            //
            // 日本語
            // D3：通常のファイル機能を v2 プロファイルに加え、既存の利用条件は維持する。
            // external-files は上記の保存済み v1 経路を使い続ける。
            if (WorkspaceToolProfiles.FILES.equals(profile) && !isWorkspaceFilesAvailable()) {
                return false;
            }
            return WorkspaceToolProfiles.lifecycleProtocol(profile) == 2
                    && client().capabilities().getLifecycleV2Profiles().contains(profile);
        } catch (DaemonException
                | IllegalStateException unavailable) {
            return false;
        }
    }

    @Override
    public boolean supportsSavedLifecycle(String profile) {
        if (!WorkspaceToolProfiles.isExternal(profile)) {
            return supportsLifecycle(profile);
        }
        try {
            var capabilities = client().capabilities();
            return capabilities.getLifecycleProtocolVersion() == 1
                    && capabilities.getFeatures().contains(profile);
        } catch (DaemonException | IllegalStateException unavailable) {
            return false;
        }
    }

    @Override
    public JsonNode settleLifecycle(
            StoreModels.OperationRecord operation) {
        try {
            return doSettleLifecycle(operation, "effects");
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private JsonNode doSettleLifecycle(
            StoreModels.OperationRecord operation, String phase) {
        SessionRecord session = sessions.requireSession(operation.tenantId(), operation.sessionId());
        if (operation.lifecycleProtocolVersion() < 0 || operation.lifecycleProtocolVersion() > 2) {
            throw new IllegalArgumentException("Unknown lifecycle protocol");
        }
        if (operation.lifecycleProtocolVersion() != 2) {
            requireShellApproval(session);
        }
        AttachmentKey key = attachmentKey(operation.tenantId(), operation.sessionId());
        HarnessSessionRef ref = lifecycleAttachment(operation, session);
        var authority = Map.<String, Object>of("operationId", operation.operationId(), "claimGeneration", operation.claimGeneration());
        var request = new LinkedHashMap<String, Object>(Map.<String, Object>of("sessionKey", Map.of("tenantId", session.tenantId(),
                "workspaceId", session.workspace().getWorkspaceId(), "sessionId", session.sessionId()),
                "kind", operation.kind().name().toLowerCase(Locale.ROOT), "authority", authority));
        if (operation.lifecycleProtocolVersion() == 2) {
            request.put("protocolVersion", 2);
            request.put("phase", phase);
            request.put("toolProfile", session.toolProfile());
        }
        try {
            return LIFECYCLE_JSON.valueToTree(client().settleLifecycle(ref, request));
        } catch (DaemonHttpException error) {
            // A lost detach ACK can leave this reference cached after the
            // Harness sealed and removed it. Retry through a current-claim
            // cleanup load; absence never proves resource completion.
            //
            // 日本語
            // 切り離しの ACK が失われると、Harness が封印して削除した後も
            // この参照がキャッシュに残ることがある。現在の処理権で後始末用の読み込みを
            // 行い再試行する。参照がないことだけでリソースの処理完了とは判断しない。
            if (operation.lifecycleProtocolVersion() == 2 && !"effects".equals(phase)
                    && error.getStatusCode() == 404) {
                removeAttachment(key, ref);
            }
            throw error;
        }
    }

    private HarnessSessionRef lifecycleAttachment(
            StoreModels.OperationRecord operation, SessionRecord session) {
        return withAttachmentLock(attachmentKey(operation.tenantId(), operation.sessionId()), () ->
                loadLifecycleAttachment(operation, session));
    }

    private HarnessSessionRef loadLifecycleAttachment(
            StoreModels.OperationRecord operation, SessionRecord session) {
        AttachmentKey key = attachmentKey(operation.tenantId(), operation.sessionId());
        HarnessSessionRef ref = attachments.get(key);
        if (ref == null) {
            AgentDefinitionCompiler.Compiled compiled = compiledDefinition(session);
            ref = client().loadSession(new LoadHarnessSession(session.sessionId(), managedSessionStore(session),
                    false, toolProfile(session), false, false,
                    WorkspaceToolProfiles.isPublicShell(toolProfile(session)) && !publicChildLaunchAvailable(session))
                    .withHarnessPlacement(placementDescriptor(session))
                    .withAgentDefinition(agentDefinition(session, false, compiled))
                    .withModelConfigDigest(modelConfigDigest(session))
                    .withMemoryStoreId(session.memoryStoreId())
                    .withSessionSkillsRef(sessionSkillsRef(session, false))
                    .withInitialSelection(initialSelection(session))
                    .withMcpServers(mcpServers(session, compiled))
                    .withHookCatalog(hookCatalog(compiled))
                    .withPublicChildAgentsVersion(session.publicChildAgentsVersion())
                    .withPublicChildModelRoute(publicChildModelRoute(session))
                    .withPublicChildExtensionAgent(publicChildExtensionAgent(session))
                    .withForegroundOnly(foregroundOnly(session))
                    .withChildWorkspaces(childWorkspaces && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session), childSnapshots && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session))
                    .forLifecycle(operation.operationId(), operation.claimGeneration(), operation.lifecycleProtocolVersion() == 2 ? 2 : 1));
            publishAttachment(key, ref);
        }
        return ref;
    }

    @Override
    public void runLifecycleChildOperation(StoreModels.OperationRecord operation,
            Map<String, Object> body) {
        try {
            SessionRecord session = sessions.requireSession(operation.tenantId(), operation.sessionId());
            if (operation.lifecycleProtocolVersion() != 2) {
                requireShellApproval(session);
            }
            client().runChildOperation(lifecycleAttachment(operation, session), body);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public void prepareLifecycleResources(StoreModels.OperationRecord operation) {
        runResourcePhase(operation, "prepare_resources");
    }

    @Override
    public void settleLifecycleResources(StoreModels.OperationRecord operation) {
        runResourcePhase(operation, "settle_resources");
    }

    private void runResourcePhase(StoreModels.OperationRecord operation, String phase) {
        try {
            doSettleLifecycle(operation, phase);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public void detachLifecycle(StoreModels.OperationRecord operation) {
        try {
            doDetachLifecycle(operation);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private void doDetachLifecycle(StoreModels.OperationRecord operation) {
        AttachmentKey key = attachmentKey(operation.tenantId(), operation.sessionId());
        HarnessSessionRef ref = attachments.get(key);
        HarnessSessionRef managementRef = mcpManagementAttachments.get(key);
        try {
            var authority = Map.<String, Object>of("operationId", operation.operationId(), "claimGeneration", operation.claimGeneration());
            if (ref == null) {
                client().detachLifecycle(operation.sessionId(), authority);
            } else {
                client().detachLifecycle(ref, authority);
            }
        } catch (DaemonHttpException error) {
            if (error.getStatusCode() != 404) {
                throw error;
            }
        }
        removeAttachment(key, ref);
        mcpManagementAttachments.remove(key, managementRef);
    }

    @Override
    public boolean isWorkspaceFilesAvailable() {
        return properties.isWorkspaceFilesEnabled();
    }

    @Override
    public Attachment createOrLoad(String tenantId, String sessionId,
            boolean loadExisting) {
        return createOrLoad(tenantId, sessionId, loadExisting, false);
    }

    @Override
    public Attachment createOrLoad(String tenantId, String sessionId,
            boolean loadExisting, boolean passiveManagedRuntimeRecovery) {
        try {
            return doCreateOrLoad(tenantId, sessionId, loadExisting,
                    passiveManagedRuntimeRecovery, false);
        } catch (DaemonHttpException error) {
            // The daemon decides this decline from the saved continuation's
            // own profile, which the capability probe above cannot see, so
            // the open/load route needs the same code-keyed mapping the
            // recovery loads carry. Keyed on the code, not the status: a
            // bare 409 still means "the Harness already holds the Session"
            // for the attachment fallbacks.
            //
            // 日本語
            // デーモンは保存済みの継続処理自身のプロファイルからこの拒否を決める。
            // 上の機能チェックからはそのプロファイルが見えないので、
            // open/load 経路でも復旧用の読み込みと同じエラーコードに
            // よる変換が必要である。ステータスだけでは判定しない。コードなしの
            // 409 は、接続のフォールバックにとって引き続き「Harness が
            // すでに Session を保持している」という意味になる。
            throw recoveryDecline(error);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    // The one translation of the daemon's terminal decline: a takeover
    // refusal that can never change under retry is terminal, not retriable.
    // Every other failure keeps its own classification.
    //
    // 日本語
    // デーモンによる最終的な拒否を変換する箇所をここにまとめる。
    // 再試行しても結果が変わらない引き継ぎ拒否は終端の失敗と
    // して扱う。それ以外の失敗はそれぞれ元の分類を保つ。
    private static RuntimeException recoveryDecline(DaemonHttpException error) {
        if (error.getStatusCode() == 409
                && HostedHarnessRecoveryDeclinedException.CODE.equals(
                        error.getErrorCode())) {
            return new HostedHarnessRecoveryDeclinedException(
                    error.getBodyField("reason"));
        }
        return error;
    }

    /**
     * Whether a create's 409 says the Session is already there, which a
     * passive re-take answers. Keyed on the code, never on the bare status:
     * the same 409 also carries a closing suspension gate, a full cold-open
     * slot, a quiescing instance and a wedged teardown. Loading again behind
     * one of those spends a second admission on a wait the caller must see,
     * and behind {@code hosted_session_open_busy} it loads a Session whose
     * journal the refused create never wrote.
     *
     * 日本語
     * 作成時の 409 が、受動的な再取得で対応できる「Session がすでに存在する」という意味かを判定する。
     * HTTP ステータスだけでなくエラーコードを見る。同じ 409 には休止の受け付け終了、コールドオープン枠の満杯、
     * インスタンスの静止処理、停止処理の停滞も含まれる。これらの後に読み込みを重ねると、呼び出し側に
     * 知らせるべき待機のために再度受け付けを消費する。{@code hosted_session_open_busy} の後では、
     * 拒否された作成がジャーナルを一度も書いていない Session を読み込んでしまう。
     */
    private static boolean alreadyHeld(DaemonHttpException error) {
        if (error.getStatusCode() != 409) {
            return false;
        }
        String code = error.getErrorCode();
        return "hosted_session_already_attached".equals(code)
                || "managed_session_already_exists".equals(code);
    }

    private Attachment doCreateOrLoad(String tenantId, String sessionId,
            boolean loadExisting, boolean passiveManagedRuntimeRecovery,
            boolean actionResponse) {
        return doCreateOrLoad(tenantId, sessionId, loadExisting, passiveManagedRuntimeRecovery, actionResponse, false);
    }

    private Attachment doCreateOrLoad(String tenantId, String sessionId,
            boolean loadExisting, boolean passiveManagedRuntimeRecovery,
            boolean actionResponse, boolean mcpManagementOnly) {
        return withAttachmentLock(attachmentKey(tenantId, sessionId), () ->
                createOrLoadAttachment(tenantId, sessionId, loadExisting,
                        passiveManagedRuntimeRecovery, actionResponse, mcpManagementOnly));
    }

    /** The body {@link #recoverForWake} would post, for a work-pull claimer to run instead. （{@link #recoverForWake} が POST する本文。プルで処理権を取得した側が代わりに実行できるようにする。） */
    Map<String, Object> passiveWakeLoad(String tenantId, String sessionId) {
        requireReadyForNewWork(tenantId, sessionId, false);
        SessionRecord session = requireAttachable(tenantId, sessionId, true, true, false);
        return client().loadSessionBody(loadRequest(session, true, false, false, null));
    }

    private SessionRecord requireAttachable(String tenantId, String sessionId, boolean loadExisting,
            boolean passiveManagedRuntimeRecovery, boolean actionResponse) {
        SessionRecord session = sessions.requireSession(tenantId, sessionId);
        requireShellApproval(session);
        if (session.publicChildAgentsVersion() == 1 && !supportsPublicChildAgents()) {
            throw publicChildRecoveryUnavailable();
        }
        if (session.workspace() != null) {
            if (!isWorkspaceFilesAvailable()) {
                throw new IllegalStateException("Hosted Workspace files are disabled");
            }
            if (actions == null) {
                throw new IllegalStateException("Hosted Workspace Sessions"
                        + " require the Managed Action store");
            }
            if (actionResponse) {
                workspaceExecution.authorizeActionResponse(session);
                if (!passiveManagedRuntimeRecovery && (!WorkspaceToolProfiles.isExternal(session.toolProfile())
                        || !workspaceExecution.isExternal(session.workspace()))) {
                    workspaceExecution.verifyMountForProbe(session.workspace());
                }
            } else if (passiveManagedRuntimeRecovery && loadExisting) {
                workspaceExecution.authorizePassiveAttachment(session);
            } else {
                workspaceExecution.authorize(session);
            }
        }
        requireApprovalSelectionSupport(session);
        return session;
    }

    private Attachment createOrLoadAttachment(String tenantId, String sessionId,
            boolean loadExisting, boolean passiveManagedRuntimeRecovery,
            boolean actionResponse, boolean mcpManagementOnly) {
        SessionRecord session = requireAttachable(tenantId, sessionId, loadExisting,
                passiveManagedRuntimeRecovery, actionResponse);
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        if (!mcpManagementOnly && !loadExisting && !attachments.containsKey(key)
                && mcpManagementAttachments.containsKey(key)) {
            return doCreateOrLoad(tenantId, sessionId, true, true, actionResponse, false);
        }
        Map<AttachmentKey, HarnessSessionRef> selectedAttachments =
                mcpManagementOnly ? mcpManagementAttachments : attachments;
        HarnessSessionRef cached = selectedAttachments.get(key);
        HarnessSessionRef attached = (passiveManagedRuntimeRecovery && loadExisting)
                || (cached != null && cached.isRecoveryCleanupOnly())
                ? load(session, passiveManagedRuntimeRecovery, false, false, mcpManagementOnly) : cached;
        boolean minted = cached != null && cached.isRecoveryCleanupOnly();
        if (attached == null) {
            attached = loadExisting ? load(session, passiveManagedRuntimeRecovery, false, false, mcpManagementOnly)
                    : create(session, passiveManagedRuntimeRecovery, mcpManagementOnly);
            if (mcpManagementOnly) {
                selectedAttachments.put(key, attached);
            }
            minted = true;
        }
        try {
            if (session.workspace() != null
                    && !approvalModeConfirmed(session, attached, minted && !mcpManagementOnly)) {
                if (mcpManagementOnly) {
                    selectedAttachments.remove(key, attached);
                } else {
                    removeAttachment(key, attached);
                }
                throw new IllegalStateException(
                        "Hosted Harness did not confirm the Session approval mode");
            }
        } catch (RuntimeException error) {
            if (mcpManagementOnly) {
                selectedAttachments.remove(key, attached);
            }
            throw error;
        }
        if (mcpManagementOnly) {
            return new Attachment(attached.getHarnessBootId(), null,
                    attached.getHarnessLastEventId(), attached.getHarnessEventEpoch());
        }
        HarnessSessionRef loaded = attached;
        attachments.compute(key, (ignored, held) -> {
            if (passiveManagedRuntimeRecovery && loadExisting) {
                HostedHarnessClient current = client;
                if (current == null) {
                    throw new IllegalStateException("Hosted Harness generation moved during passive load");
                }
                String liveBootId = current.capabilities().getBootId();
                if (!liveBootId.equals(loaded.getHarnessBootId())) {
                    throw new IllegalStateException("Hosted Harness generation moved during passive load");
                }
            }
            setRecoveryMarker(key, loaded);
            return loaded;
        });
        HarnessSessionRef published = attachments.computeIfPresent(key, (ignored, held) -> {
            if (held != loaded) {
                return held;
            }
            if (passiveManagedRuntimeRecovery && loadExisting) {
                HostedHarnessClient current = client;
                if (current == null || !current.capabilities().getBootId().equals(loaded.getHarnessBootId())) {
                    pendingRecovery.remove(key);
                    return null;
                }
            }
            return loaded;
        });
        if (passiveManagedRuntimeRecovery && loadExisting && published != loaded) {
            throw new IllegalStateException("Hosted Harness generation moved during passive load");
        }
        return new Attachment(attached.getHarnessBootId(),
                HarnessSdkValues.recovery(attached.getRuntimeRecovery()),
                attached.getHarnessLastEventId(),
                attached.getHarnessEventEpoch());
    }

    @Override
    public Admission submit(String tenantId, String sessionId,
            String promptId,
            List<Map<String, Object>> input, String payloadDigest) {
        return submit(tenantId, sessionId, promptId, input, payloadDigest, null);
    }

    @Override
    public Admission submit(String tenantId, String sessionId, String promptId,
            List<Map<String, Object>> input, String payloadDigest, String ingestTurnId) {
        try {
            return doSubmit(tenantId, sessionId, promptId, input,
                    payloadDigest, ingestTurnId);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private boolean feature(HarnessFeature feature) {
        try {
            return feature.in(client().capabilities().getFeatures());
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    @Override
    public boolean supportsPublicChildAgents() {
        try {
            // D5′: a pooled worker that advertises the feature admits children
            // too; the capability negotiation, not the deployment shape, gates.
            //
            // 日本語
            // D5′：プール内でも機能を通知したワーカーは子を受け入れる。
            // 条件はデプロイ形態ではなく機能のネゴシエーションで決まる。
            return feature(HarnessFeature.PUBLIC_CHILD_AGENTS)
                    && supportsLifecycle(WorkspaceToolProfiles.SHELL);
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    @Override
    public boolean supportsApprovalSelection() {
        return feature(HarnessFeature.APPROVAL_SELECTION);
    }

    @Override
    public boolean supportsLiveApprovalSelection() {
        return feature(HarnessFeature.LIVE_APPROVAL_SELECTION);
    }

    @Override
    public boolean supportsAutoApproval() {
        return feature(HarnessFeature.AUTO_APPROVAL);
    }

    @Override
    public boolean supportsPermissionRules() {
        return feature(HarnessFeature.PERMISSION_RULES);
    }

    @Override
    public boolean supportsAgentDefinitionApprovalSelection() {
        return feature(HarnessFeature.AGENT_DEFINITION_APPROVAL_SELECTION);
    }

    private boolean supportsApprovalSelection(SessionRecord session) {
        return session.agentDefinitionDigest() == null
                ? supportsApprovalSelection() : supportsAgentDefinitionApprovalSelection();
    }

    @Override
    public boolean supportsPlanMode() {
        return feature(HarnessFeature.PLAN_MODE);
    }

    @Override
    public boolean supportsSessionSkills() {
        return sessionStore.isEnabled() && feature(HarnessFeature.SESSION_SKILLS);
    }

    @Override
    public boolean supportsMcpManagement() {
        return sessionStore.isEnabled() && feature(HarnessFeature.MCP_MANAGEMENT);
    }

    @Override
    public Map<String, Object> mcpManagement(String tenantId, String sessionId) {
        try {
            requireReadyForNewWork(tenantId, sessionId, false);
            HarnessSessionRef ref = mcpManagementAttachment(tenantId, sessionId, true);
            return client().mcpManagement(ref);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public Map<String, Object> manageMcp(String tenantId, String sessionId, Map<String, Object> command) {
        try {
            requireReadyForNewWork(tenantId, sessionId, false);
            HarnessSessionRef ref = mcpManagementAttachment(tenantId, sessionId, true);
            return client().manageMcp(ref, command);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public Map<String, Object> mcpManagementOperation(String tenantId, String sessionId, String operationId) {
        try {
            requireReadyForNewWork(tenantId, sessionId, false);
            HarnessSessionRef ref = mcpManagementAttachment(tenantId, sessionId, false);
            return client().mcpManagementOperation(ref, operationId);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public boolean supportsClientFiles() {
        return sessionStore.isEnabled() && feature(HarnessFeature.CLIENT_FILES);
    }

    @Override
    public boolean supportsClientFiles(SessionRecord session) {
        // Mirror the register route's refusal (hosted-harness-session): a
        // foregroundOnly or profile-less Session never declares a client-files
        // catalog, so the capability must not advertise it there.
        //
        // 日本語
        // 登録ルート（hosted-harness-session）の拒否条件と一致させる。
        // foregroundOnly またはプロファイルなしの Session は
        // クライアントファイルのカタログを宣言しないため、機能としても通知しない。
        if (!supportsClientFiles()) {
            return false;
        }
        try {
            return !foregroundOnly(session)
                    && session.toolProfile() != null && !session.toolProfile().isBlank();
        } catch (RuntimeBrokerException unavailable) {
            // foregroundOnly reads the SSH storage authority, which refuses with
            // workspace_unavailable when the storage row is degraded. The
            // capability is computed for every Session in a list, so fail closed
            // for this one Session instead of failing the whole list; a workspace
            // whose storage authority is unavailable cannot serve client files.
            //
            // 日本語
            // foregroundOnly は SSH ストレージの管理元を参照し、
            // ストレージレコードが劣化状態なら workspace_unavailable で
            // 拒否される。この機能は一覧の各 Session に対して計算するので、
            // 一覧全体を失敗させず、この Session だけを利用不可にする。
            // ストレージの管理元が利用できないワークスペースはクライアントファイルを提供できない。
            return false;
        }
    }

    @Override
    public Map<String, Object> clientFilesOperation(String tenantId, String sessionId, Map<String, Object> body) {
        try {
            requireReadyForNewWork(tenantId, sessionId, false);
            HarnessSessionRef ref = mcpManagementAttachment(tenantId, sessionId, true);
            return client().clientFilesOperation(ref, body);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public boolean supportsSessionExtensions() {
        return sessionStore.isEnabled() && feature(HarnessFeature.SESSION_EXTENSIONS);
    }

    @Override
    public boolean supportsPackagePreparation() {
        return feature(HarnessFeature.PACKAGE_PREPARATION);
    }

    @Override
    public PreparedPackage preparePackage(Map<String, Object> metadata, InputStream source) {
        try {
            HostedHarnessClient owner = client();
            Map<String, Object> descriptor = owner.prepareManagedPackage(metadata, source);
            Map<String, Object> scope = new LinkedHashMap<>(metadata);
            scope.remove("input");
            return new PreparedPackage(descriptor,
                    owner.managedPackageArchive((String) descriptor.get("preparationId"), scope));
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public Map<String, Object> inspectPackage(Map<String, Object> metadata, InputStream source) {
        try {
            return client().inspectManagedPackage(metadata, source);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public Map<String, Object> previewPackage(Map<String, Object> metadata, InputStream source) {
        try {
            return client().previewManagedPackage(metadata, source);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public boolean supportsRuntimeSkillImport() {
        return feature(HarnessFeature.RUNTIME_SKILL_IMPORT);
    }

    @Override
    public Map<String, Object> runtimeSkillCandidates(String tenant, String session) {
        try {
            requireReadyForNewWork(tenant, session, false);
            HarnessSessionRef ref = mcpManagementAttachment(tenant, session, false);
            return client().runtimeSkillCandidates(ref);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public Map<String, Object> runtimeSkillSnapshot(String tenant, String session, Map<String, Object> request) {
        try {
            requireReadyForNewWork(tenant, session, false);
            HarnessSessionRef ref = mcpManagementAttachment(tenant, session, false);
            return client().runtimeSkillSnapshot(ref, request);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    @SuppressWarnings("unchecked")
    public Map<String, Object> runtimeSkillArchive(String tenant, String session, Map<String, Object> request) {
        try {
            requireReadyForNewWork(tenant, session, false);
            Map<String, Object> owner = (Map<String, Object>) request.get("owner");
            HarnessSessionRef ref = mcpManagementAttachment(tenant, session, false);
            return client().runtimeSkillArchive(ref, (String) request.get("operationId"),
                    (String) request.get("preparationId"), (String) owner.get("bindingId"), (String) owner.get("generation"),
                    ((Number) request.get("offset")).longValue());
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public Map<String, Object> applyExtensions(String tenantId, String sessionId, Map<String, Object> command) {
        try {
            requireReadyForNewWork(tenantId, sessionId, false);
            HarnessSessionRef ref = extensionAttachment(tenantId, sessionId);
            return client().applyExtensions(ref, command);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public Map<String, Object> continueExtensionOperation(String tenantId, String sessionId, String operationId, boolean recoverPrevious) {
        try {
            HarnessSessionRef ref = extensionAttachment(tenantId, sessionId);
            return client().continueExtensionOperation(ref, operationId, recoverPrevious);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private HarnessSessionRef extensionAttachment(String tenantId, String sessionId) {
        HarnessSessionRef attached = attachments.get(attachmentKey(tenantId, sessionId));
        if (attached == null) {
            SessionRecord session = sessions.requireSession(tenantId, sessionId);
            createOrLoad(tenantId, sessionId, session.harnessBootId() != null, true);
            attached = attachments.get(attachmentKey(tenantId, sessionId));
        }
        if (attached == null) {
            throw new DaemonException("The original Session must be resumed first");
        }
        return attached;
    }

    @Override
    public boolean supportsInputAttachments() {
        return feature(HarnessFeature.INPUT_ATTACHMENTS);
    }

    @Override
    public boolean supportsUserMessageQueue() {
        return feature(HarnessFeature.USER_MESSAGE_QUEUE);
    }

    @Override
    public boolean supportsSideQueries() {
        try {
            return sessionStore.isEnabled() && HarnessFeature.SIDE_QUERY.in(client().capabilities().getFeatures());
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    @Override
    public boolean supportsEventIngest() {
        return sessionStore.isEnabled() && feature(HarnessFeature.EVENT_INGEST);
    }

    @Override
    public SideQueryTarget prepareSideQuery() {
        if (!supportsSideQueries()) {
            throw new ManagedAgentException(409, "unsupported_feature", "Hosted side queries are unavailable.");
        }
        var selected = client();
        return new SideQueryTarget() {
            @Override public String instanceId() {
                return selected.capabilities().getInstanceId() == null
                        ? selected.capabilities().getBootId() : selected.capabilities().getInstanceId();
            }
            @Override public String bootId() { return selected.capabilities().getBootId(); }
            @Override public Map<String, Object> submit(Map<String, Object> body) {
                return selected.submitSideQuery(body);
            }
            @Override public Map<String, Object> status(String queryId, Map<String, Object> claim) {
                try {
                    return selected.readSideQuery(queryId, claim);
                } catch (HostedHarnessGenerationException lost) {
                    return Map.of("queryId", queryId, "state", "settled", "active", false);
                } catch (DaemonHttpException absent) {
                    if (absent.getStatusCode() != 404) {
                        throw absent;
                    }
                    return Map.of("queryId", queryId, "state", "settled", "active", false);
                }
            }
            @Override public void cancel(String queryId, Map<String, Object> claim) {
                selected.cancelSideQuery(queryId, claim);
            }
            @Override public void close() { }
        };
    }

    @Override
    public boolean supportsContextCompression() {
        return feature(HarnessFeature.CONTEXT_COMPRESSION);
    }

    @Override
    public ContextCompressionSubmission prepareContextCompression(String tenantId, String sessionId,
            Map<String, Object> body) {
        requireReadyForNewWork(tenantId, sessionId, false);
        reattachTakenOver(tenantId, sessionId);
        HarnessSessionRef ref = attachment(tenantId, sessionId, true);
        var preparedClient = client();
        if (!HarnessFeature.CONTEXT_COMPRESSION.in(preparedClient.capabilities().getFeatures())) {
            throw new ManagedAgentException(
                    409, "unsupported_feature",
                    "Hosted context compression is unavailable.");
        }
        return () -> {
            try {
                return preparedClient.compressContext(ref, body);
            } catch (HostedHarnessGenerationException error) {
                adoptGeneration(error);
                throw error;
            }
        };
    }

    @Override
    public Map<String, Object> runContextCompression(String tenantId, String sessionId,
            Map<String, Object> body) {
        return prepareContextCompression(tenantId, sessionId, body).submit();
    }

    @Override
    public Map<String, Object> readContextCompression(String tenantId, String sessionId,
            String operationId) {
        try {
            reattachTakenOver(tenantId, sessionId);
            HarnessSessionRef ref = attachment(tenantId, sessionId, true);
            return client().readContextCompression(ref, operationId);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public boolean supportsModelSelection() {
        return feature(HarnessFeature.MODEL_SELECTION);
    }

    @Override
    public boolean supportsPersonalMemory() {
        return sessionStore.isEnabled() && feature(HarnessFeature.PERSONAL_MEMORY);
    }

    @Override
    public boolean supportsModelConfiguration() {
        return sessionStore.isEnabled() && feature(HarnessFeature.MODEL_CONFIGURATION);
    }

    private String modelConfigDigest(SessionRecord session) {
        if (session.modelConfigDigest() != null && !supportsModelConfiguration()) {
            throw new IllegalStateException("Hosted Session model configuration is unavailable");
        }
        return session.modelConfigDigest();
    }

    private Admission doSubmit(String tenantId, String sessionId,
            String promptId,
            List<Map<String, Object>> input, String payloadDigest, String ingestTurnId) {
        SessionRecord session = requireReadyForNewWork(tenantId, sessionId, false);
        HarnessSessionRef ref = attachment(tenantId, sessionId, true);
        SubmitHarnessTurn.Builder builder = SubmitHarnessTurn.builder()
                .session(ref)
                .promptId(promptId)
                .payloadDigest(payloadDigest)
                .deadline(properties.getTurnDeadline());
        var selection = sessions.findTurnModelSelection(tenantId, sessionId, promptId);
        if (selection != null) {
            if (!supportsModelSelection()) {
                throw new IllegalStateException("Hosted model selection is unavailable");
            }
            builder.modelSelection(selection.modelId(), selection.revision());
        }
        var policy = sessions.findTurnApprovalSelection(tenantId, sessionId, promptId);
        // Revision zero uses the immutable definition on every Harness generation.
        //
        // 日本語
        // リビジョン 0 は Harness のどの世代でも不変の定義を使う。
        if (policy != null && policy.revision() > 0) {
            requireExtendedApprovalSupport(policy);
            if (supportsApprovalSelection(session)) {
                if (policy.planMode() && (WorkspaceToolProfiles.isExternal(session.toolProfile())
                        || !supportsPlanMode())) {
                    throw new IllegalStateException("Hosted Plan mode is unavailable");
                }
                builder.approvalSelection(policy.mode(), policy.revision(), policy.planMode(), policy.permissionRules());
            } else {
                throw new IllegalStateException("Hosted approval selection is unavailable");
            }
        }
        if (input.stream().anyMatch(block -> "image".equals(block.get("type")) || "resource".equals(block.get("type")))
                && !supportsInputAttachments()) {
            throw new IllegalStateException("Hosted input attachments are unavailable");
        }
        input.forEach(builder::addContent);
        if (ingestTurnId != null) {
            builder.eventIngest(ingestTurnId);
        }
        PromptReceipt receipt = turnAdmission(tenantId, sessionId, ref,
                attached -> client().submitTurn(builder.session(attached).build()));
        return new Admission(receipt.getLastEventId(),
                receipt.getEventEpoch());
    }

    @Override
    public Admission continueManagedRuntime(String tenantId,
            String sessionId, String promptId, String checkpointId,
            String activationId) {
        try {
            return doContinueManagedRuntime(tenantId, sessionId, promptId,
                    checkpointId, activationId);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private Admission doContinueManagedRuntime(String tenantId,
            String sessionId, String promptId, String checkpointId,
            String activationId) {
        requireReadyForNewWork(tenantId, sessionId, false);
        sessions.findTurnApprovalSelection(tenantId, sessionId, promptId);
        // Resolve the attachment BEFORE fetching the client: the resolution
        // may block on a create/load round trip, and an adoption closing the
        // captured client during that window would strand this call on a
        // dead instance instead of the rebuilt one.
        //
        // 日本語
        // クライアントを取得する前に接続を解決する。
        // 解決には create/load の往復待ちがあり得る。
        // 先にクライアントを取得すると、その間の世代引き継ぎで閉じられたインスタンスに
        // 対して呼び出すことになり、再構築したクライアントを使えない。
        HarnessSessionRef ref = attachment(tenantId, sessionId, true);
        PromptReceipt receipt = turnAdmission(tenantId, sessionId, ref,
                attached -> client().continueManagedRuntime(attached, promptId, checkpointId, activationId));
        completeRecovery(attachmentKey(tenantId, sessionId), ref);
        return new Admission(receipt.getLastEventId(),
                receipt.getEventEpoch());
    }

    @Override
    public Admission cancelManagedRuntime(String tenantId, String sessionId,
            String promptId, String checkpointId, String activationId) {
        try {
            return doCancelManagedRuntime(tenantId, sessionId, promptId,
                    checkpointId, activationId);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private Admission doCancelManagedRuntime(String tenantId,
            String sessionId, String promptId, String checkpointId,
            String activationId) {
        HarnessSessionRef ref = sessions.requireSession(tenantId, sessionId).workspace() == null
                ? cancellationAttachment(tenantId, sessionId)
                : cancellationAttachment(tenantId, sessionId, promptId);
        PromptReceipt receipt = client().cancelManagedRuntime(
                new CancelManagedRuntime(ref,
                        promptId, checkpointId, activationId));
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        attachments.computeIfPresent(key, (ignored, held) -> {
            var recovery = ref.getRuntimeRecovery();
            if (held == ref && recovery != null
                    && checkpointId.equals(recovery.getCheckpointId())
                    && activationId.equals(recovery.getActivationId())) {
                pendingRecovery.remove(key);
            }
            return held;
        });
        return new Admission(receipt.getLastEventId(),
                receipt.getEventEpoch());
    }

    @Override
    public SourceStream stream(String tenantId, String sessionId,
            long lastEventId,
            String eventEpoch) {
        try {
            return doStream(tenantId, sessionId, lastEventId, eventEpoch);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private SourceStream doStream(String tenantId, String sessionId,
            long lastEventId, String eventEpoch) {
        HarnessSessionRef ref = attachment(tenantId, sessionId, false);
        return openStream(client(), ref, lastEventId, eventEpoch);
    }

    @Override
    public SourceStream observeStream(String tenantId, String sessionId, String bootId,
            long lastEventId, String eventEpoch) {
        requireShellApproval(sessions.requireSession(tenantId, sessionId));
        HarnessSessionRef ref = attachments.get(attachmentKey(tenantId, sessionId));
        if (bootId == null || ref == null || !bootId.equals(ref.getHarnessBootId())) {
            throw new IllegalStateException("Original Harness attachment is unavailable");
        }
        HostedHarnessClient source = client();
        if (!bootId.equals(source.capabilities().getBootId())) {
            throw new IllegalStateException("Original Harness generation is unavailable");
        }
        return openStream(source, ref, lastEventId, eventEpoch);
    }

    @Override
    public void pushEvents(String tenantId, String sessionId, String turnId, String promptId,
            String eventEpoch, long afterSequence) {
        requireShellApproval(sessions.requireSession(tenantId, sessionId));
        // Like an observed stream, a push follows the attachment that admitted the Turn and never loads one.
        //
        // 日本語
        // 観測中のストリームと同様、プッシュはその Turn を受け入れた接続をたどる。接続を新しく読み込むことはない。
        HarnessSessionRef ref = attachments.get(attachmentKey(tenantId, sessionId));
        if (ref == null) {
            throw new IllegalStateException("Original Harness attachment is unavailable");
        }
        try {
            client().pushEvents(ref, turnId, promptId, eventEpoch, afterSequence);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private SourceStream openStream(HostedHarnessClient source, HarnessSessionRef ref,
            long lastEventId, String eventEpoch) {
        HarnessEventStream stream = source.streamEvents(
                StreamHarnessEvents.builder()
                        .session(ref)
                        .lastEventId(lastEventId)
                        .eventEpoch(eventEpoch)
                        .build());
        return new SourceStream() {
            @Override
            public String eventEpoch() {
                return stream.getEventEpoch();
            }

            @Override
            public SourceEvent next() {
                DaemonEvent event = stream.next();
                return event == null ? null : new SourceEvent(event.getId(),
                        event.getType(), event.getData(),
                        event.getPromptId(), event.getMetadata());
            }

            @Override
            public boolean recoveryBlocked(long afterEventId) {
                var status = source.getStatus(ref);
                Object blocked = status.getRaw().get("recoveryBlocked");
                if (blocked != null && !(blocked instanceof Boolean)) {
                    throw new IllegalStateException(
                            "Hosted Harness recoveryBlocked is not a boolean");
                }
                return !status.hasActivePrompt() && Boolean.TRUE.equals(blocked)
                        && source.getTranscript(GetHarnessTranscript.builder()
                                .session(ref).cursor(Long.toString(afterEventId)).limit(1).build())
                                .getEvents().isEmpty();
            }

            @Override
            public void close() {
                stream.close();
            }
        };
    }

    @Override
    public void resolveAction(
            String tenantId,
            String sessionId,
            String actionId,
            JsonNode response) {
        try {
            doResolveAction(tenantId, sessionId, actionId, response);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private void doResolveAction(
            String tenantId,
            String sessionId,
            String actionId,
            JsonNode response) {
        SessionRecord session = requireReadyForNewWork(tenantId, sessionId, true);
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        Supplier<HarnessSessionRef> resolve = () -> {
            HarnessSessionRef cached = attachments.get(key);
            if (cached != null) {
                return cached;
            }
            // A resident Harness refuses an ordinary load after the dispatcher loses its cache.
            //
            // 日本語
            // ディスパッチャーがキャッシュを失った後、常駐 Harness は通常の読み込みを拒否する。
            doCreateOrLoad(tenantId, sessionId, true,
                    sessionStore.isEnabled() || session.workspace() != null
                            || workspaceExecution.verifiedRecoveryEnabled(), true);
            return attachments.get(key);
        };
        List<Map<String, Object>> answers = null;
        if (response.has("answers")) {
            answers = new ArrayList<>();
            for (JsonNode answer : response.get("answers")) {
                Map<String, Object> item = new LinkedHashMap<>();
                item.put("questionId", answer.path("questionId").textValue());
                if (answer.has("optionIds")) {
                    List<String> options = new ArrayList<>();
                    answer.get("optionIds").forEach(option -> options.add(option.textValue()));
                    item.put("optionIds", options);
                }
                if (answer.has("text")) {
                    item.put("text", answer.get("text").textValue());
                }
                answers.add(item);
            }
        }
        List<Map<String, Object>> questionAnswers = answers;
        withAttachment(tenantId, sessionId, true, resolve, ref -> {
            if (questionAnswers != null) {
                client().resolveQuestion(ref, actionId, questionAnswers, response.path("inputRevision").asLong(),
                        response.path("policyRevision").asText());
            } else {
                client().resolveAction(
                            ref,
                            actionId,
                            response.path("optionId").asText(),
                            response.path("inputRevision").asLong(),
                            response.path("policyRevision").asText());
            }
            return null;
        });
    }

    @Override
    public void cancel(String tenantId, String sessionId) {
        try {
            doCancel(tenantId, sessionId);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private void doCancel(String tenantId, String sessionId) {
        SessionRecord session = sessions.requireSession(tenantId, sessionId);
        requireShellApproval(session);
        if (session.workspace() != null) {
            throw new IllegalStateException("Hosted Workspace cancellation requires the original promptId");
        }
        HarnessSessionRef ref = cancellationAttachment(tenantId, sessionId);
        client().cancelTurn(ref);
        completeRecovery(attachmentKey(tenantId, sessionId), ref);
    }

    @Override
    public void cancelOriginalTurn(String tenantId, String sessionId, String promptId) {
        try {
            requireTargetedCancellation(promptId);
            HarnessSessionRef ref = cancellationAttachment(tenantId, sessionId, promptId);
            client().cancelTurn(ref, promptId);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public void rename(String tenantId, String sessionId, String title) {
        try {
            doRename(tenantId, sessionId, title);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public void rename(String tenantId, String sessionId, String title, long revision) {
        try {
            HarnessSessionRef ref = attachment(tenantId, sessionId, false);
            client().updateSessionTitle(ref, title, revision);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private void doRename(String tenantId, String sessionId, String title) {
        HarnessSessionRef ref = attachment(tenantId, sessionId, false);
        client().updateSessionTitle(ref, title);
    }

    @Override
    public Map<String, Object> runAutomationOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        try {
            if ("cancel_run".equals(body.get("kind"))) {
                HarnessSessionRef ref = committedStopAttachment(tenantId, sessionId, false);
                return client().runAutomationOperation(ref, body);
            }
            // Automation operations drive new work (a fire admits an input
            // and wakes a turn), so a cached attachment is no admission:
            // the Workspace checks submit and continueManagedRuntime run
            // apply to every relay.
            //
            // 日本語
            // オートメーション操作は新しい作業を起動する（発火すると入力を
            // 受理してターンを起こす）。キャッシュ済みの接続は受理の根拠にならず、
            // submit と continueManagedRuntime が
            // 行う Workspace のチェックをすべての中継にも適用する。
            requireReadyForNewWork(tenantId, sessionId, false);
            // Resolve the attachment BEFORE fetching the client: the
            // resolution may block on a create/load round trip, and an
            // adoption closing the captured client during that window
            // would strand this call on a dead instance instead of the
            // rebuilt one (the ordering doContinueManagedRuntime follows).
            //
            // 日本語
            // クライアントの取得より先に接続を
            // 解決する（doContinueManagedRuntime と
            // 同じ順序）。create/load の往復を待つ間に世代引き継ぎが
            // クライアントを閉じる可能性があるため、先に取得すると
            // 再構築されたインスタンスの代わりに無効なインスタンスを使ってしまう。
            return withAttachment(tenantId, sessionId, () -> {
                reattachTakenOver(tenantId, sessionId);
                return automationAttachment(tenantId, sessionId);
            }, ref -> client().runAutomationOperation(ref, body));
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public void runChildOperation(String tenantId, String sessionId,
            Map<String, Object> body) {
        try {
            // Same ordering as the automation relay: the attachment
            // resolves first, the client reads after it.
            //
            // 日本語
            // オートメーション中継と同じく、
            // 先に接続を解決し、その後クライアントを取得する。
            Supplier<HarnessSessionRef> resolve = () -> {
                if (!attachments.containsKey(attachmentKey(tenantId, sessionId))
                        && sessions.requireSession(tenantId, sessionId)
                                .harnessBootId() != null) {
                    // Relay writes reattach the original Session without
                    // driving the parent's parked Turn.
                    //
                    // 日本語
                    // 中継での書き込みは元の Session に再接続するが、
                    // 親の保留中の Turn は進めない。
                    createOrLoad(tenantId, sessionId, true, true);
                }
                return attachment(tenantId, sessionId, true);
            };
            if ("cancel".equals(body.get("kind")) || "close_scope".equals(body.get("kind"))) {
                HarnessSessionRef ref = resolve.get();
                client().runChildOperation(ref, body);
                return;
            }
            withAttachment(tenantId, sessionId, resolve, ref -> {
                client().runChildOperation(ref, body);
                return null;
            });
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public Map<String, Object> runMessageOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        try {
            // A receipt admits an input and wakes a turn in its target, and
            // the consume reconciliation reloads a Session whose wake pump
            // then runs the waiting input: both drive new work, so they take
            // the automation relay's Workspace checks. The sender's own
            // steps are journal writes, and H4e-b3's command verbs (a body
            // naming commandId) commit no input and never start work, so
            // they keep the same journal admission as the sender's steps
            // without the Workspace view. Every verb re-attaches a Session
            // a prior control-plane process attached, since the relay's
            // ledger outlives that process.
            //
            // 日本語
            // 受領処理は対象側で入力を受理してターンを起こす。消費状態の照合も、
            // Session を読み込み直した後で起動処理が待機中の入力を
            // 実行する。いずれも新しい作業を進めるので、オートメーション中継と
            // 同じ Workspace チェックを適用する。送信側自身の
            // ステップはジャーナルへの書き込みである。H4e-b3 の
            // コマンド操作（本文に commandId があるもの）も入力を
            // コミットせず、作業を開始しないため、送信側と同じく
            // Workspace の参照が不要なジャーナルの受理条件を使う。
            // 中継の台帳はコントロールプレーンのプロセス終了後も残るため、
            // どの操作も前のプロセスが接続した Session に再接続する。
            Object kind = body.get("kind");
            if ("stop".equals(kind)) {
                // Resolve the attachment before fetching the client: the
                // load can adopt a new generation, which closes the old one.
                //
                // 日本語
                // 読み込み時に新しい世代を引き継いで古いクライアントを閉じることが
                // あるため、先に接続を解決してからクライアントを取得する。
                HarnessSessionRef ref = messageStopAttachment(tenantId, sessionId);
                return client().runMessageOperation(ref, body);
            }
            if ("receive".equals(kind) || "consume".equals(kind)) {
                requireReadyForNewWork(tenantId, sessionId, false);
            }
            return withAttachment(tenantId, sessionId, () -> {
                reattachTakenOver(tenantId, sessionId);
                return attachment(tenantId, sessionId, true);
            }, ref -> client().runMessageOperation(ref, body));
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    /**
     * H4f × H4d-b: the attachment a stopped run's message stop goes
     * through. A Session this process does not hold is loaded with its
     * message inputs already stopped, so the load's wake pump never starts
     * one before the stop arrives; a Session an earlier process attached
     * re-attaches passively, driving nothing. It is authorized by the
     * committed stop its caller read, not by a CANCELLING Turn (message
     * work never makes one) or a grant that may have changed since.
     *
     * 日本語
     * H4f × H4d-b：停止済み実行のメッセージ停止操作が使う接続。このプロセスが保持していない Session は
     * メッセージ入力をあらかじめ停止してから読み込み、起動処理が停止要求の到着前に入力を実行しないようにする。以前のプロセスが
     * 接続していた Session には受動的に再接続し、作業を進めない。認可の根拠は呼び出し元が読み取ったコミット済みの停止記録であり、
     * メッセージ処理では作られない CANCELLING の Turn や、その後変更された可能性のある許可情報は使わない。
     */
    private HarnessSessionRef messageStopAttachment(String tenantId,
            String sessionId) {
        return committedStopAttachment(tenantId, sessionId, true);
    }

    private HarnessSessionRef committedStopAttachment(String tenantId,
            String sessionId, boolean stopMessages) {
        return withAttachmentLock(attachmentKey(tenantId, sessionId), () ->
                loadCommittedStopAttachment(tenantId, sessionId, stopMessages));
    }

    private HarnessSessionRef loadCommittedStopAttachment(String tenantId,
            String sessionId, boolean stopMessages) {
        SessionRecord session = sessions.requireSession(tenantId, sessionId);
        requireShellApproval(session);
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef cached = attachments.get(key);
        if (cached != null) {
            return cached;
        }
        if (session.workspace() != null) {
            if (!isWorkspaceFilesAvailable()) {
                throw new IllegalStateException("Hosted Workspace files are disabled");
            }
            if (actions == null) {
                throw new IllegalStateException("Hosted Workspace Sessions"
                        + " require the Managed Action store");
            }
            workspaceExecution.authorizeCommittedStop(session);
        }
        AgentDefinitionCompiler.Compiled compiled = compiledDefinition(session);
        LoadHarnessSession load = new LoadHarnessSession(session.sessionId(),
                        managedSessionStore(session),
                        session.harnessBootId() != null, toolProfile(session),
                        false, false,
                        WorkspaceToolProfiles.isPublicShell(toolProfile(session)) && !publicChildLaunchAvailable(session))
                        .withHarnessPlacement(placementDescriptor(session))
                        .withAgentDefinition(agentDefinition(session, false, compiled))
                        .withModelConfigDigest(modelConfigDigest(session))
                        .withMemoryStoreId(session.memoryStoreId())
                        .withSessionSkillsRef(sessionSkillsRef(session, false))
                    .withInitialSelection(initialSelection(session))
                        .withMcpServers(mcpServers(session, compiled))
                        .withHookCatalog(hookCatalog(compiled))
                        .withPublicChildAgentsVersion(session.publicChildAgentsVersion())
                        .withPublicChildModelRoute(publicChildModelRoute(session))
                    .withPublicChildExtensionAgent(publicChildExtensionAgent(session))
                        .withForegroundOnly(foregroundOnly(session))
                        .withChildWorkspaces(childWorkspaces && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session), childSnapshots && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session));
        HarnessSessionRef attached = client().loadSession(
                stopMessages ? load.withStoppedMessages() : load);
        if (session.workspace() != null && !actions.approvalMode(tenantId,
                sessionId).equals(attached.getApprovalMode())) {
            throw new IllegalStateException(
                    "Hosted Harness did not confirm the Session approval mode");
        }
        publishAttachment(key, attached);
        return attached;
    }

    /**
     * A Session a prior control-plane process attached: a plain load
     * answers hosted_session_already_attached until the Harness evicts it,
     * so re-attach through the takeover load a Turn uses
     * (HarnessCoordinator.runClaimed).
     *
     * 日本語
     * 以前のコントロールプレーンのプロセスが接続した Session は、Harness が破棄するまで
     * 通常の読み込みに hosted_session_already_attached を返す。
     * Turn と同じ引き継ぎ用の読み込み（HarnessCoordinator.runClaimed）で再接続する。
     */
    private void reattachTakenOver(String tenantId, String sessionId) {
        if (!attachments.containsKey(attachmentKey(tenantId, sessionId))
                && sessions.requireSession(tenantId, sessionId)
                        .harnessBootId() != null) {
            recoverManagedRuntime(tenantId, sessionId, false);
        }
    }

    @Override
    public Map<String, Object> runChannelOperation(String tenantId,
            String sessionId, Map<String, Object> body) {
        try {
            requireReadyForNewWork(tenantId, sessionId, false);
            if ("cancel_delivery".equals(body.get("kind"))) {
                HarnessSessionRef ref = channelAttachment(tenantId, sessionId);
                return client().runChannelOperation(ref, body);
            }
            return withAttachment(tenantId, sessionId, () -> channelAttachment(tenantId, sessionId),
                    ref -> client().runChannelOperation(ref, body));
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public String closeSession(String tenantId, String sessionId) {
        try {
            return doCloseSession(tenantId, sessionId);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public String writerIdentity() {
        HostedHarnessClient current = client;
        if (current == null) {
            return null;
        }
        try {
            return current.capabilities().getBootId();
        } catch (RuntimeException closed) {
            return null;
        }
    }

    @Override
    public void recoverForWake(String tenantId, String sessionId) {
        try {
            requireReadyForNewWork(tenantId, sessionId, false);
            // Passive load always makes a round trip, even with a cached ref, and never
            // drives an unrelated foreground Turn. The loaded wake pump owns its inputs.
            //
            // 日本語
            // 受動的な読み込みは、キャッシュに参照があっても必ず往復し、
            // 無関係なフォアグラウンド Turn は進めない。入力は読み込み先の起動処理が管理する。
            doCreateOrLoad(tenantId, sessionId, true, true, false);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public boolean activateForWake(String tenantId, String sessionId) {
        try {
            AttachmentKey key = attachmentKey(tenantId, sessionId);
            HarnessSessionRef observed = attachments.get(key);
            if (observed != null) {
                // The caller reaches this verb only when the SQL wake fence
                // shows no live writer, so a reference cached here is stale:
                // a suspended Session's sealed writer leaves one behind
                // until its owning path repairs it, and reporting "already
                // attached" would strand the wake on the slow SQL scan.
                // Remove exactly the observed reference and its marker; a
                // concurrent load that published a newer attachment keeps
                // it, and the recheck below then reports it attached. The
                // management cache is published separately (a management-only
                // load returns before the attachments publish), so its entries
                // never alias the reference observed above: evict its own
                // observed reference under the same per-key identity rule.
                //
                // 日本語
                // 呼び出し元がこの操作に達するのは SQL の起動フェンスに
                // 有効な書き手がない場合だけなので、ここにキャッシュされた参照は古い。
                // 休止した Session では封印された書き手が
                // 元の処理による修復まで参照を残す。そこで「接続済み」と
                // 報告すると、起動は遅い SQL 走査を待つことになる。
                // 観測した参照と対応するマーカーだけを取り除き、
                // 同時に読み込みが新しい接続を登録した場合はそれを維持する。
                // 後続の再確認が新しい接続を検出する。
                // 管理用キャッシュは別に登録され、管理専用の読み込みは
                // 通常の接続が登録される前に戻るため、
                // 上で観測した参照と同じものではない。管理用キャッシュ自身の
                // 観測済み参照を、同じキー別の同一性チェックで除去する。
                HarnessSessionRef observedManagement = mcpManagementAttachments.get(key);
                removeAttachment(key, observed);
                if (observedManagement != null) {
                    mcpManagementAttachments.remove(key, observedManagement);
                }
                if (attachments.containsKey(key)) {
                    return false;
                }
            }
            // The relay verbs' new-work order: the Workspace checks, then a
            // Session a prior control-plane process attached re-attaches
            // through the takeover load, then the attachment itself.
            //
            // 日本語
            // 新規作業を行う中継操作の順序。Workspace を検査し、
            // 以前のコントロールプレーンのプロセスが接続した Session
            // なら引き継ぎ用の読み込みで再接続してから、接続自体を取得する。
            requireReadyForNewWork(tenantId, sessionId, false);
            reattachTakenOver(tenantId, sessionId);
            attachment(tenantId, sessionId, true);
            return true;
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public List<AttachedSession> attachedSessions() {
        return attachments.keySet().stream()
                .map(key -> poolEndpoint == null
                        ? new AttachedSession(key.tenantId(), key.sessionId())
                        : new AttachedSession(key.tenantId(), key.sessionId(),
                                writerIdentity(), key.placementEpoch()))
                .toList();
    }

    private String doCloseSession(String tenantId, String sessionId) {
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef managementRef = mcpManagementAttachments.get(key);
        removeAttachment(key, attachments.get(key));
        mcpManagementAttachments.remove(key, managementRef);
        HostedHarnessClient current = client();
        current.closeSession(sessionId);
        // The client rejects an answer from any other boot.
        //
        // 日本語
        // 別の起動世代から返された応答はクライアントが拒否する。
        return current.capabilities().getBootId();
    }

    @Override
    public void close() {
        HostedHarnessClient current;
        clientLock.lock();
        try {
            closed = true;
            current = client;
            client = null;
        } finally {
            clientLock.unlock();
        }
        // client.close() awaits its executors for seconds; holding
        // clientLock across it stalls every client() caller behind the
        // shutdown wait. The capture keeps the no-leak guarantee: builds
        // publish under the same lock, so a client built later either sees
        // closed or is captured here.
        //
        // 日本語
        // client.close() はエグゼキューターの停止を数秒待つ。
        // 呼び出し中に clientLock を保持すると、すべての client()
        // 呼び出しがシャットダウン待ちに巻き込まれる。ここで対象を取得すれば解放漏れを防げる。
        // 構築時の登録も同じロックで保護されるので、
        // 後から構築したクライアントはクローズ済み状態を検知するか、ここで回収される。
        if (current != null) {
            current.close();
        }
        attachments.forEach(this::removeAttachment);
        mcpManagementAttachments.forEach((key, ref) -> mcpManagementAttachments.remove(key, ref));
    }

    /**
     * A channel route's Session is created without input, so the Harness
     * holds no journal for it until its first channel operation: create it
     * then. A Session the Harness already holds answers the create with 409,
     * which create() turns into a load.
     *
     * 日本語
     * チャネル経由の Session は入力なしで作るため、チャネル操作を初めて実行するまで Harness にジャーナルがない。
     * その時点で作成する。すでに Harness が保持している Session は作成に 409 を返し、create() が読み込みに切り替える。
     */
    private HarnessSessionRef channelAttachment(String tenantId,
            String sessionId) {
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attachment = attachments.get(key);
        if (attachment == null) {
            SessionRecord session = sessions.requireSession(tenantId,
                    sessionId);
            try {
                createOrLoad(tenantId, sessionId,
                        session.harnessBootId() != null, false);
            } catch (DaemonHttpException error) {
                // The Harness still holds the Session this control plane
                // attached before it restarted: re-take it passively, the
                // way the other cold attachments re-acquire a live one.
                //
                // 日本語
                // 再起動前のコントロールプレーンが接続した Session を
                // Harness がまだ保持している。コールド状態のほかの接続で
                // 稼働中の Session を再取得するときと同様、受動的に引き継ぐ。
                if (!alreadyHeld(error)) {
                    throw error;
                }
                createOrLoad(tenantId, sessionId, true, true);
            }
            attachment = attachments.get(key);
        }
        return attachment;
    }

    /**
     * An automation verb can be the first thing a Session ever does: a
     * Session created with no input has no journal on the Harness to load,
     * so resolve it the way that first Turn would — create when the store
     * never bound a boot id, and re-take passively when the Harness
     * already holds the Session. The create also binds the boot id at
     * Session level, so the next cold verb loads instead of collecting
     * the create's 409.
     *
     * 日本語
     * オートメーション操作が Session の最初の作業になることもある。入力なしで作った Session は
     * Harness に読み込むジャーナルがないため、最初の Turn と同じ方法で解決する。ストアに起動 ID が
     * 登録されていなければ作成し、Harness がすでに保持していれば受動的に引き継ぐ。作成時には起動 ID を
     * Session 単位で登録するので、次のコールド状態の操作は作成して 409 を受け取る代わりに最初から読み込める。
     */
    private HarnessSessionRef automationAttachment(String tenantId,
            String sessionId) {
        SessionRecord session = sessions.requireSession(tenantId, sessionId);
        requireShellApproval(session);
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attachment = attachments.get(key);
        if (attachment == null || attachment.isRecoveryCleanupOnly()) {
            boolean bound = session.harnessBootId() != null;
            try {
                createOrLoad(tenantId, sessionId, bound, false);
            } catch (DaemonHttpException error) {
                // The Harness already holds a Session this store never
                // bound (a peer's create, or this one's lost answer):
                // re-take it passively, the way the channel attachment
                // does.
                //
                // 日本語
                // Harness が、ストアにはまだ紐付けのない
                // Session をすでに保持している。
                // 別ノードで作成したか、このノードが作成の応答を失った場合である。
                // チャネル接続と同様、受動的に引き継ぐ。
                if (!alreadyHeld(error)) {
                    throw error;
                }
                createOrLoad(tenantId, sessionId, true, true);
            }
            attachment = attachments.get(key);
            if (!bound && attachment != null) {
                sessions.bindSessionHarness(tenantId, sessionId,
                        attachment.getHarnessBootId());
            }
        }
        return attachment;
    }

    private HarnessSessionRef mcpManagementAttachment(String tenantId, String sessionId, boolean initialize) {
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attached = attachments.get(key);
        if (attached == null) {
            SessionRecord session = sessions.requireSession(tenantId, sessionId);
            doCreateOrLoad(tenantId, sessionId, !initialize || session.harnessBootId() != null, false, false, true);
            attached = mcpManagementAttachments.get(key);
        }
        return attached;
    }

    private HarnessSessionRef attachment(String tenantId, String sessionId, boolean newWork) {
        requireShellApproval(sessions.requireSession(tenantId, sessionId));
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attachment = attachments.get(key);
        if (attachment == null || newWork && attachment.isRecoveryCleanupOnly()) {
            createOrLoad(tenantId, sessionId, true,
                    !newWork && workspaceExecution.verifiedRecoveryEnabled());
            attachment = attachments.get(key);
        }
        return attachment;
    }

    private HarnessSessionRef cancellationAttachment(String tenantId, String sessionId) {
        requireShellApproval(sessions.requireSession(tenantId, sessionId));
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attached = attachments.get(key);
        if (attached == null) {
            recoverManagedRuntime(tenantId, sessionId, true);
            attached = attachments.get(key);
        }
        return attached;
    }

    private HarnessSessionRef cancellationAttachment(String tenantId, String sessionId, String promptId) {
        SessionRecord session = sessions.requireSession(tenantId, sessionId);
        requireShellApproval(session);
        requireTargetedCancellation(promptId);
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef attached = attachments.get(key);
        if (attached == null || attached.isRecoveryCleanupOnly()) {
            recoverManagedRuntime(tenantId, sessionId, true, promptId);
            attached = attachments.get(key);
        }
        return attached;
    }

    private void requireTargetedCancellation(String promptId) {
        if (promptId == null) {
            throw new IllegalStateException("Hosted Workspace cancellation requires the original promptId");
        }
        if (!client().capabilities().getFeatures().contains("targeted-cancel/1")) {
            throw new IllegalStateException("Hosted targeted cancellation is unavailable");
        }
    }

    private SessionRecord requireReadyForNewWork(String tenantId, String sessionId, boolean actionResponse) {
        SessionRecord session = sessions.requireSession(tenantId, sessionId);
        requireShellApproval(session);
        if (session.workspace() != null) {
            if (!isWorkspaceFilesAvailable()) {
                throw new IllegalStateException("Hosted Workspace files are disabled");
            }
            if (actionResponse) {
                workspaceExecution.authorizeActionResponse(session);
                if (!WorkspaceToolProfiles.isExternal(session.toolProfile()) || !workspaceExecution.isExternal(session.workspace())) {
                    workspaceExecution.verifyMountForProbe(session.workspace());
                }
            } else {
                workspaceExecution.authorize(session);
            }
        }
        requireApprovalSelectionSupport(session);
        return session;
    }

    private HarnessSessionRef create(SessionRecord session, boolean passiveManagedRuntimeRecovery, boolean mcpManagementOnly) {
        requireApprovalSelectionSupport(session);
        try {
            String profile = toolProfile(session);
            CreateHarnessSession.Builder builder =
                    CreateHarnessSession.builder()
                            .harnessSessionId(session.sessionId())
                            .modelConfigDigest(modelConfigDigest(session))
                            .memoryStoreId(session.memoryStoreId())
                            .harnessPlacement(placementDescriptor(session))
                            .approvalMode(
                                    session.workspace() == null
                                            && session.agentDefinitionDigest() == null
                                            ? approvalMode
                                            : parseApprovalMode(
                                                    actions.approvalMode(
                                                            session.tenantId(),
                                                            session.sessionId())))
                            .approvalTimeoutMs(properties.getApprovalTimeout().toMillis())
                            .toolProfile(profile)
                            .foregroundOnly(foregroundOnly(session))
                            .childWorkspaces(childWorkspaces && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session))
                            .childSnapshots(childSnapshots && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session));
            builder.publicChildAgentsVersion(session.publicChildAgentsVersion()).publicChildModelRoute(publicChildModelRoute(session)).publicChildExtensionAgent(publicChildExtensionAgent(session));
            if (WorkspaceToolProfiles.isPublicShell(profile) && !publicChildLaunchAvailable(session)) {
                builder.suppressChildAgents();
            }
            if (toolPublication.isEnabled()
                    && (WorkspaceToolProfiles.isPublicShell(profile)
                            || WorkspaceToolProfiles.isExternalShell(profile)
                            || WorkspaceToolProfiles.isInternalTeamLead(profile))) {
                builder.captureBytes(toolPublication.getExecutionBytes());
            }
            ManagedSessionStoreConnection store = managedSessionStore(
                    session);
            if (store != null) {
                builder.managedSessionStore(store);
            }
            AgentDefinitionCompiler.Compiled compiled = compiledDefinition(session);
            List<Map<String, Object>> mcp = mcpServers(session, compiled);
            if (mcp != null) {
                builder.mcpServers(mcp);
            }
            Map<String, Object> hooks = hookCatalog(compiled);
            if (hooks != null) {
                builder.hookCatalog(hooks);
            }
            Map<String, Object> definition = agentDefinition(session, true, compiled);
            if (definition != null) {
                builder.agentDefinition(definition);
            }
            builder.sessionSkillsRef(sessionSkillsRef(session, true)).initialSelection(initialSelection(session));
            StoreModels.SessionLineage lineage = sessions.findChildLineage(
                    session.tenantId(), session.sessionId());
            if (lineage != null) {
                builder.lineage(lineage.parentSessionId(),
                        lineage.rootSessionId(), lineage.parentChildRunId(),
                        lineage.depth());
            }
            return client().createSession(builder.build());
        } catch (DaemonHttpException error) {
            if (!alreadyHeld(error)) {
                throw error;
            }
            return load(session, passiveManagedRuntimeRecovery || canLoadResident(error, mcpManagementOnly),
                    false, false, mcpManagementOnly);
        } catch (SessionCreationOutcomeUnknownException error) {
            try {
                return load(session, passiveManagedRuntimeRecovery, false, false, mcpManagementOnly);
            } catch (DaemonHttpException conflict) {
                if (passiveManagedRuntimeRecovery || !canLoadResident(conflict, mcpManagementOnly)) {
                    throw conflict;
                }
                return load(session, true, false, false);
            }
        }
    }

    private boolean canLoadResident(DaemonHttpException error, boolean mcpManagementOnly) {
        return !mcpManagementOnly && sessionStore.isEnabled()
                && error.getStatusCode() == 409
                && "hosted_session_already_attached".equals(error.getErrorCode());
    }

    private HarnessSessionRef load(SessionRecord session,
            boolean passiveManagedRuntimeRecovery,
            boolean driveRuntimeRecovery, boolean cancellationTakeover) {
        return load(session, passiveManagedRuntimeRecovery, driveRuntimeRecovery, cancellationTakeover, false, null);
    }

    private HarnessSessionRef load(SessionRecord session,
            boolean passiveManagedRuntimeRecovery,
            boolean driveRuntimeRecovery, boolean cancellationTakeover, boolean mcpManagementOnly) {
        return load(session, passiveManagedRuntimeRecovery, driveRuntimeRecovery, cancellationTakeover, mcpManagementOnly, null);
    }

    private HarnessSessionRef load(SessionRecord session,
            boolean passiveManagedRuntimeRecovery,
            boolean driveRuntimeRecovery, boolean cancellationTakeover, String promptId) {
        return load(session, passiveManagedRuntimeRecovery, driveRuntimeRecovery, cancellationTakeover, false, promptId);
    }

    private HarnessSessionRef load(SessionRecord session,
            boolean passiveManagedRuntimeRecovery,
            boolean driveRuntimeRecovery, boolean cancellationTakeover, boolean mcpManagementOnly, String promptId) {
        LoadHarnessSession request = loadRequest(session, passiveManagedRuntimeRecovery, driveRuntimeRecovery,
                cancellationTakeover, promptId);
        return mcpManagementOnly ? client().loadMcpManagementSession(request) : client().loadSession(request);
    }

    private LoadHarnessSession loadRequest(SessionRecord session, boolean passiveManagedRuntimeRecovery,
            boolean driveRuntimeRecovery, boolean cancellationTakeover, String promptId) {
        if ((cancellationTakeover && session.workspace() != null) || promptId != null) {
            requireTargetedCancellation(promptId);
        }
        if (!cancellationTakeover) {
            requireApprovalSelectionSupport(session);
        }
        String profile = toolProfile(session);
        ManagedSessionStoreConnection store = managedSessionStore(session);
        AgentDefinitionCompiler.Compiled compiled = compiledDefinition(session);
        LoadHarnessSession request = new LoadHarnessSession(session.sessionId(), store,
                passiveManagedRuntimeRecovery, profile,
                driveRuntimeRecovery, cancellationTakeover,
                WorkspaceToolProfiles.isPublicShell(profile) && !publicChildLaunchAvailable(session))
                .withHarnessPlacement(placementDescriptor(session))
                .withAgentDefinition(agentDefinition(session, false, compiled))
                .withModelConfigDigest(modelConfigDigest(session))
                .withMemoryStoreId(session.memoryStoreId())
                .withSessionSkillsRef(sessionSkillsRef(session, false))
                    .withInitialSelection(initialSelection(session))
                .withMcpServers(mcpServers(session, compiled))
                .withHookCatalog(hookCatalog(compiled))
                .withPublicChildAgentsVersion(session.publicChildAgentsVersion())
                .withPublicChildModelRoute(publicChildModelRoute(session))
                    .withPublicChildExtensionAgent(publicChildExtensionAgent(session))
                .withForegroundOnly(foregroundOnly(session))
                .withChildWorkspaces(childWorkspaces && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session), childSnapshots && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session));
        if (promptId != null) {
            request.withCancellationPromptId(promptId);
        }
        return request;
    }

    @Override
    public Attachment recoverManagedRuntime(String tenantId, String sessionId,
            boolean cancellation) {
        try {
            return doRecoverManagedRuntime(tenantId, sessionId,
                    cancellation);
        } catch (DaemonHttpException error) {
            throw recoveryDecline(error);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public Attachment recoverManagedRuntime(String tenantId, String sessionId,
            boolean cancellation, String promptId) {
        return cancellation ? recoverManagedCancellation(tenantId, sessionId, promptId)
                : recoverManagedRuntime(tenantId, sessionId, false);
    }

    @Override
    public Attachment recoverManagedCancellation(String tenantId, String sessionId) {
        return recoverManagedCancellation(tenantId, sessionId, null);
    }

    @Override
    public Attachment recoverManagedCancellation(String tenantId,
            String sessionId, String promptId) {
        try {
            return doRecoverManagedCancellation(tenantId, sessionId, promptId);
        } catch (DaemonHttpException error) {
            throw recoveryDecline(error);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private Attachment doRecoverManagedCancellation(String tenantId,
            String sessionId, String promptId) {
        SessionRecord session = requireRecoverableSession(tenantId, sessionId,
                true);
        return loadCancellationTakeover(session, promptId);
    }

    @Override
    public Attachment recoverManagedFailureCancellation(String tenantId,
            String sessionId, String turnId, String dispatchOwner) {
        return recoverManagedFailureCancellation(tenantId, sessionId, turnId, dispatchOwner, null);
    }

    @Override
    public Attachment recoverManagedFailureCancellation(String tenantId,
            String sessionId, String turnId, String dispatchOwner, String promptId) {
        SessionRecord session = sessions.requireSession(tenantId, sessionId);
        requireShellApproval(session);
        if (session.workspace() == null || !isWorkspaceFilesAvailable()
                || actions == null) {
            throw new IllegalStateException("Hosted Workspace files are unavailable");
        }
        workspaceExecution.authorizeRecoveryCancellation(session, turnId, dispatchOwner);
        try {
            return loadCancellationTakeover(session, promptId);
        } catch (DaemonHttpException error) {
            throw recoveryDecline(error);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    @Override
    public void discardManagedRecovery(String tenantId, String sessionId) {
        // The recheck must ask the Broker again, not replay the snapshot the
        // park was decided on. Dropping the cached attachment forces the
        // next load to re-read; a concurrent stream keeps its own ref.
        //
        // 日本語
        // 再確認では保留を決めたときのスナップショットを再利用せず、
        // Broker に再度照会する。キャッシュ済みの接続を除去して次の
        // 読み込みで再取得させる。同時に動作中のストリームは自身の参照を保持する。
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        removeAttachment(key, attachments.get(key));
    }

    @Override
    public RecoveryStatus inspectRecovery(String tenantId, String sessionId, String promptId) {
        var current = client;
        var ref = attachments.get(attachmentKey(tenantId, sessionId));
        if (current == null || ref == null) {
            return null;
        }
        return recoveryEvidence(current.getStatus(ref, promptId));
    }

    @Override
    public RecoveryStatus inspectUnattachedRecovery(SessionRecord session, String promptId) {
        if (attachments.containsKey(attachmentKey(session.tenantId(), session.sessionId()))
                || workspaceExecution == null || !workspaceExecution.isExternal(session.workspace())) {
            return null;
        }
        try {
            return recoveryEvidence(client().getUnattachedStatus(session.sessionId(), promptId));
        } catch (HostedHarnessGenerationException stale) {
            adoptGeneration(stale);
            throw stale;
        }
    }

    private static RecoveryStatus recoveryEvidence(HarnessSessionStatus status) {
        var evidence = status == null ? null : status.getRecovery();
        return evidence == null ? null : new RecoveryStatus(evidence.getState(), evidence.getReasonCode(),
                evidence.getPromptId(), evidence.isInputSettled(), evidence.isContinuationReady(),
                evidence.isNextTurnAllowed());
    }

    @Override
    public Attachment cachedRecoveryAttachment(String tenantId, String sessionId) {
        var ref = attachments.get(attachmentKey(tenantId, sessionId));
        return ref == null ? null : new Attachment(ref.getHarnessBootId(), null,
                ref.getHarnessLastEventId(), ref.getHarnessEventEpoch());
    }

    @Override
    public boolean recheckRecoveryCleanup(String tenantId, String sessionId, String promptId) {
        try {
            return doRecheckRecoveryCleanup(tenantId, sessionId, promptId);
        } catch (HostedHarnessGenerationException error) {
            adoptGeneration(error);
            throw error;
        }
    }

    private boolean doRecheckRecoveryCleanup(String tenantId, String sessionId, String promptId) {
        var ref = withAttachmentLock(attachmentKey(tenantId, sessionId), () ->
                recoveryCleanupAttachment(tenantId, sessionId, promptId));
        if (ref == null) {
            return false;
        }
        var evidence = client().getStatus(ref, promptId).getRecovery();
        if (evidence != null && evidence.isNextTurnAllowed()) {
            return true;
        }
        if (evidence == null || !evidence.isInputSettled() || !evidence.isContinuationReady()
                || !"cleanup_pending".equals(evidence.getState())) {
            return false;
        }
        workspaceExecution.authorizePassiveAttachment(sessions.requireSession(tenantId, sessionId));
        client().recheckRecoveryCleanup(ref, promptId);
        return true;
    }

    private HarnessSessionRef recoveryCleanupAttachment(String tenantId, String sessionId, String promptId) {
        var current = client();
        var key = attachmentKey(tenantId, sessionId);
        var ref = attachments.get(key);
        if (ref == null) {
            var session = sessions.requireSession(tenantId, sessionId);
            AgentDefinitionCompiler.Compiled compiled = compiledDefinition(session);
            if (session.workspace() == null || !isWorkspaceFilesAvailable()
                    || !current.capabilities().getFeatures().contains("recovery-cleanup/1")
                    || WorkspaceToolProfiles.MCP.equals(session.toolProfile()) || hookCatalog(compiled) != null) {
                return null;
            }
            workspaceExecution.authorizePassiveAttachment(session);
            var loaded = current.loadSession(new LoadHarnessSession(sessionId, managedSessionStore(session), false,
                    toolProfile(session), false, false, WorkspaceToolProfiles.isPublicShell(session.toolProfile()) && !publicChildLaunchAvailable(session))
                    .withHarnessPlacement(placementDescriptor(session))
                    .withAgentDefinition(agentDefinition(session, false, compiled))
                    .withModelConfigDigest(modelConfigDigest(session))
                    .withMemoryStoreId(session.memoryStoreId())
                    .withSessionSkillsRef(sessionSkillsRef(session, false))
                    .withInitialSelection(initialSelection(session))
                    .withPublicChildAgentsVersion(session.publicChildAgentsVersion())
                    .withPublicChildModelRoute(publicChildModelRoute(session))
                    .withPublicChildExtensionAgent(publicChildExtensionAgent(session))
                    .withForegroundOnly(foregroundOnly(session))
                    .withChildWorkspaces(childWorkspaces && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session), childSnapshots && session.publicChildAgentsVersion() == 0 && !sshWorkspace(session))
                    .forRecoveryCleanup(promptId));
            attachments.compute(key, (ignored, held) -> {
                if (held != null) {
                    return held;
                }
                HostedHarnessClient live = client;
                if (live == null || !live.capabilities().getBootId().equals(loaded.getHarnessBootId())) {
                    throw new IllegalStateException("Hosted Harness generation moved during cleanup load");
                }
                setRecoveryMarker(key, loaded);
                return loaded;
            });
            ref = attachments.computeIfPresent(key, (ignored, held) -> {
                if (held == loaded) {
                    HostedHarnessClient live = client;
                    if (live == null || !live.capabilities().getBootId().equals(loaded.getHarnessBootId())) {
                        pendingRecovery.remove(key);
                        return null;
                    }
                }
                return held;
            });
            if (ref == null) {
                throw new IllegalStateException("Hosted Harness generation moved during cleanup load");
            }
        }
        return ref;
    }

    private Attachment loadCancellationTakeover(SessionRecord session, String promptId) {
        return withAttachmentLock(attachmentKey(session.tenantId(), session.sessionId()), () ->
                doLoadCancellationTakeover(session, promptId));
    }

    private Attachment doLoadCancellationTakeover(SessionRecord session, String promptId) {
        AttachmentKey key = attachmentKey(session.tenantId(), session.sessionId());
        // A Session THIS Harness already serves can still park a dead
        // generation's Turn: the plain cancel route settles nothing there
        // and answered the coded refusal, so the cancellation load always
        // goes out — the redispatch path's healthy-attachment shortcut
        // would swallow it. The fresh ref replaces the cached entry.
        //
        // 日本語
        // 現在の Harness がすでに提供している Session でも、
        // 死んだ世代の Turn が保留中のことがある。その場合、
        // 通常のキャンセル経路では何も確定せずコード付きの拒否を返しているので、
        // 必ずキャンセル用の読み込みを送る。再ディスパッチ経路の「接続が正常なら再利用する」近道を使うと、
        // キャンセルが実行されない。新しい参照でキャッシュ内の項目を置き換える。
        if (session.workspace() != null || promptId != null) {
            requireTargetedCancellation(promptId);
        }
        HarnessSessionRef previous = attachments.get(key);
        HarnessSessionRef attached = load(session, true, false, true, promptId);
        attachments.compute(key, (ignored, held) -> {
            if (promptId != null && held != previous) {
                throw new IllegalStateException("Hosted cancellation attachment changed during load");
            }
            if (attached.getRuntimeRecovery() != null) {
                pendingRecovery.add(key);
            } else {
                pendingRecovery.remove(key);
            }
            return attached;
        });
        return new Attachment(attached.getHarnessBootId(),
                pendingRecovery.contains(key) ? HarnessSdkValues.recovery(attached.getRuntimeRecovery())
                        : null,
                attached.getHarnessLastEventId(),
                attached.getHarnessEventEpoch());
    }

    /**
     * Whether the Harness ref carries the Session's recorded approval mode.
     * A recovery path may have already cached the minted ref, so a failed
     * check also evicts it before later verbs can use it unchecked.
     *
     * 日本語
     * Harness の参照が、Session に記録された承認モードを持つかを確認する。復旧経路ですでに発行済み参照を
     * キャッシュした可能性があるため、不一致ならキャッシュからも除き、後続操作が未検証のまま使わないようにする。
     */
    private boolean approvalModeConfirmed(SessionRecord session,
            HarnessSessionRef ref, boolean minted) {
        AttachmentKey key = attachmentKey(session.tenantId(),
                session.sessionId());
        try {
            return actions.approvalMode(session.tenantId(), session.sessionId())
                    .equals(ref.getApprovalMode());
        } catch (RuntimeException unanswered) {
            if (minted) {
                removeAttachment(key, ref);
            }
            throw unanswered;
        }
    }

    private SessionRecord requireRecoverableSession(String tenantId,
            String sessionId, boolean cancellation) {
        SessionRecord session = sessions.requireSession(tenantId, sessionId);
        requireShellApproval(session);
        if (session.workspace() != null) {
            if (!isWorkspaceFilesAvailable()) {
                throw new IllegalStateException("Hosted Workspace files are disabled");
            }
            if (actions == null) {
                throw new IllegalStateException("Hosted Workspace Sessions"
                        + " require the Managed Action store");
            }
            if (cancellation) {
                workspaceExecution.authorizeCancellation(session);
            } else {
                workspaceExecution.authorize(session);
            }
        }
        return session;
    }

    private Attachment doRecoverManagedRuntime(String tenantId,
            String sessionId, boolean cancellation) {
        return withAttachmentLock(attachmentKey(tenantId, sessionId), () ->
                recoverManagedRuntimeAttachment(tenantId, sessionId, cancellation));
    }

    private Attachment recoverManagedRuntimeAttachment(String tenantId,
            String sessionId, boolean cancellation) {
        SessionRecord session = requireRecoverableSession(tenantId, sessionId,
                cancellation);
        if (cancellation && session.workspace() != null) {
            throw new IllegalStateException("Hosted Workspace cancellation requires the original promptId");
        }
        if (!cancellation) {
            requireApprovalSelectionSupport(session);
        }
        AttachmentKey key = attachmentKey(tenantId, sessionId);
        HarnessSessionRef cached = attachments.get(key);
        boolean minted = cached == null || cached.isRecoveryCleanupOnly();
        if (cached == null || cached.isRecoveryCleanupOnly()) {
            HarnessSessionRef attached = load(session, cancellation,
                    !cancellation, cancellation);
            publishAttachment(key, attached);
            cached = attached;
        } else {
            // A Session this Harness already serves is healthy, not parked on
            // a dead owner: reuse the attachment instead of re-loading it.
            //
            // 日本語
            // この Harness がすでに提供している Session は正常であり、
            // 失われた所有者のもとで保留されてはいない。再度読み込まず既存の接続を使う。
        }
        if (session.workspace() != null
                && !approvalModeConfirmed(session, cached, minted)) {
            removeAttachment(key, cached);
            throw new IllegalStateException(
                    "Hosted Harness did not confirm the Session approval mode");
        }
        // The snapshot of the takeover load that created the attachment is
        // handed out again only until its continue or cancel has been
        // admitted; after that a re-entered Turn just resumes its stream.
        //
        // 日本語
        // 接続を作成した引き継ぎ読み込みのスナップショットを再度渡すのは、
        // その続行またはキャンセルが受理されるまでである。以後、
        // 再度入った Turn は自身のストリームを再開するだけである。
        return new Attachment(cached.getHarnessBootId(),
                pendingRecovery.contains(key) ? HarnessSdkValues.recovery(cached.getRuntimeRecovery())
                        : null,
                cached.getHarnessLastEventId(),
                cached.getHarnessEventEpoch());
    }

    private void requireShellApproval(SessionRecord session) {
        if (session.workspace() != null
                && (WorkspaceToolProfiles.isPublicShell(session.toolProfile())
                        || WorkspaceToolProfiles.isExternalShell(session.toolProfile()))
                && (actions == null || !WorkspaceToolProfiles.supportsApprovalMode(
                        actions.approvalMode(session.tenantId(), session.sessionId())))) {
            throw new IllegalStateException("Hosted Workspace Shell requires a valid persisted approval mode");
        }
    }

    private void requireApprovalSelectionSupport(SessionRecord session) {
        if (WorkspaceToolProfiles.isExternal(session.toolProfile())) {
            if (!supportsLifecycle(session.toolProfile()) || session.workspace() == null
                    || workspaceExecution == null || !workspaceExecution.isExternal(session.workspace())
                    || !"qwen-code".equals(session.agentId()) || session.agentDefinitionDigest() != null
                    || session.publicChildAgentsVersion() != 0
                    || sessions.findChildLineage(session.tenantId(), session.sessionId()) != null
                    || sessionSkills != null && initialSelection(session) != null) {
                throw new IllegalStateException("External Workspace files profile is unavailable");
            }
        }
        var active = sessions.findActiveTurns(session.tenantId(), List.of(session.sessionId())).get(session.sessionId());
        var activeTurn = active == null ? null : sessions.findTurn(session.tenantId(), session.sessionId(), active.turnId())
                .orElseThrow(() -> new IllegalStateException("The active Turn is missing"));
        if (activeTurn != null && activeTurn.input().stream().anyMatch(block -> "image".equals(block.get("type"))
                || "resource".equals(block.get("type")))
                && (WorkspaceToolProfiles.isExternal(session.toolProfile()) || !supportsInputAttachments())) {
            throw new IllegalStateException("Hosted input attachments are unavailable");
        }
        if (!WorkspaceToolProfiles.supportsApprovalSelection(session)) {
            return;
        }
        var selected = sessions.findApprovalSelections(session.tenantId(), List.of(session.sessionId())).get(session.sessionId());
        requireExtendedApprovalSupport(selected);
        if (selected != null && selected.planMode()
                && (WorkspaceToolProfiles.isExternal(session.toolProfile()) || !supportsPlanMode())) {
            throw new IllegalStateException("Hosted Plan mode is unavailable");
        }
        boolean changed = selected != null && selected.revision() > 0;
        if (!supportsApprovalSelection(session) && (changed
                || WorkspaceToolProfiles.isPublicShell(session.toolProfile()) && "yolo".equals(session.approvalMode()))) {
            throw new IllegalStateException("Hosted approval selection is unavailable");
        }
        if (changed) {
            if (activeTurn != null) {
                var policy = sessions.findTurnApprovalSelection(session.tenantId(), session.sessionId(), activeTurn.promptId());
                if (policy == null) {
                    throw new IllegalStateException("The active Turn approval snapshot is missing");
                }
                requireExtendedApprovalSupport(policy);
                if (policy.revision() < selected.revision() && !supportsLiveApprovalSelection()) {
                    throw new IllegalStateException("Hosted live approval selection is unavailable");
                }
                if (policy.planMode() && (WorkspaceToolProfiles.isExternal(session.toolProfile())
                        || !supportsPlanMode())) {
                    throw new IllegalStateException("Hosted Plan mode is unavailable");
                }
            }
        }
    }

    private void requireExtendedApprovalSupport(ApiModels.WebShellApprovalSelection policy) {
        if (policy != null && "auto".equals(policy.mode()) && !supportsAutoApproval()) {
            throw new IllegalStateException("Hosted classifier approval is unavailable");
        }
        if (policy != null && policy.permissionRules() != null && !supportsPermissionRules()) {
            throw new IllegalStateException("Hosted permission rules are unavailable");
        }
    }

    private Map<String, Object> publicChildModelRoute(SessionRecord session) {
        if (session.publicChildAgentsVersion() != 1) {
            return null;
        }
        if (!supportsPublicChildAgents()) {
            throw publicChildRecoveryUnavailable();
        }
        var lineage = sessions.findChildLineage(session.tenantId(), session.sessionId());
        if (lineage == null) {
            return null;
        }
        var run = extensions.findRecord(session.tenantId(), lineage.parentSessionId(), "child_run", lineage.parentChildRunId()).orElseThrow();
        var launch = extensions.readRecordResource(session.tenantId(), lineage.parentSessionId(), run.required("inputRef"));
        var route = launch.required("publicLaunch").required("modelRoute");
        Map<String, Object> result = new LinkedHashMap<>(Map.of("authType", route.required("authType").textValue(),
                "endpointDigest", route.required("endpointDigest").textValue(),
                "providerPin", route.required("providerPin").textValue()));
        if (route.has("origin")) {
            var origin = route.get("origin");
            result.put("origin", Map.of("modelId", origin.required("modelId").textValue(),
                    "authType", origin.required("authType").textValue(), "endpointDigest", origin.required("endpointDigest").textValue(),
                    "providerPin", origin.required("providerPin").textValue()));
        }
        return result;
    }

    // #17260: a Session persisted under the public-child (shell) topology
    // cannot be opened by a Harness without public child agents. That is a
    // property of the Session's durable shape, not a transient outage, so
    // the typed decline ends the recovery instead of the generic
    // IllegalStateException feeding the coordinator's retry lane forever.
    // The decline demands positive evidence: supportsPublicChildAgents()
    // folds an unreachable daemon (and a pooled placement) into false,
    // which is safe for admission but here would terminally fail Turns on
    // a transient outage. Only a completed capabilities read that proves
    // the feature absent declines; anything else keeps the ordinary
    // transient refusal.
    //
    // 日本語
    // #17260：公開の子（Shell）の構成で永続化された Session は、
    // 公開の子エージェントに未対応の Harness では開けない。
    // Session に保存された構造に由来し、一時障害ではないため、
    // 種別の分かる拒否で復旧を終了する。
    // 汎用の IllegalStateException としてコーディネーターが
    // 再試行を繰り返すことを防ぐ。ただし拒否には明確な証拠が必要である。
    // supportsPublicChildAgents() はデーモンに
    // 到達できない場合やプールへの配置も false にまとめる。
    // 受け付けを判定するには安全でも、復旧で使えば一時障害の Turn を
    // 永久失敗にしてしまう。機能情報を正常に取得し、
    // 非対応が確定した場合だけ最終的に拒否する。それ以外は通常の一時的な拒否として扱う。
    private RuntimeException publicChildRecoveryUnavailable() {
        try {
            var capabilities = client().capabilities();
            boolean advertised = HarnessFeature.PUBLIC_CHILD_AGENTS.in(capabilities.getFeatures())
                    && capabilities.getLifecycleV2Profiles().contains(WorkspaceToolProfiles.SHELL);
            if (poolEndpoint == null && !advertised) {
                return new HostedHarnessRecoveryDeclinedException(
                        HostedHarnessRecoveryDeclinedException.REASON_PUBLIC_CHILD_UNSUPPORTED);
            }
        } catch (DaemonException | IllegalStateException unreachable) {
            // Fall through to the transient refusal below.
            //
            // 日本語
            // 以下の一時的な拒否の処理に進む。
        }
        return new IllegalStateException("Hosted Harness public child recovery is unsupported");
    }

    private Map<String, Object> publicChildExtensionAgent(SessionRecord session) {
        if (session.publicChildAgentsVersion() != 1) {
            return null;
        }
        var lineage = sessions.findChildLineage(session.tenantId(), session.sessionId());
        if (lineage == null) {
            return null;
        }
        var run = extensions.findRecord(session.tenantId(), lineage.parentSessionId(), "child_run", lineage.parentChildRunId()).orElseThrow();
        var envelope = extensions.readRecordResource(session.tenantId(), lineage.parentSessionId(), run.required("inputRef"));
        var launch = envelope.path("publicLaunch");
        if (launch.path("version").asInt() != 2) {
            return null;
        }
        var view = launch.required("extensionAgent");
        var bundle = extensions.readRecordResource(session.tenantId(), lineage.parentSessionId(), view.required("bundleRef"));
        var copied = resources.publishInheritedExtensionResource(session.tenantId(), session.workspace().getWorkspaceId(), session.sessionId(),
                extensions.readCommittedResource(session.tenantId(), lineage.parentSessionId(), view.get("bundleRef")));
        for (var entry : bundle.required("packages")) {
            var ref = entry.required("contributionsRef");
            var manifest = extensions.readRecordResource(session.tenantId(), lineage.parentSessionId(), ref);
            resources.publishInheritedExtensionResource(session.tenantId(), session.workspace().getWorkspaceId(), session.sessionId(),
                    extensions.readCommittedResource(session.tenantId(), lineage.parentSessionId(), ref));
            for (var part : manifest.required("parts")) {
                resources.publishInheritedExtensionResource(session.tenantId(), session.workspace().getWorkspaceId(), session.sessionId(),
                        extensions.readCommittedResource(session.tenantId(), lineage.parentSessionId(), part));
            }
        }
        return Map.of("extensionAgent", extensionJson.convertValue(view, Map.class),
                "effectiveConfigRef", Map.of("resourceId", copied.resourceId(), "kind", copied.kind(), "schemaVersion", copied.schemaVersion(),
                        "byteLength", copied.byteLength(), "digest", copied.digest()));
    }

    private boolean publicChildCapabilityAdmitted(SessionRecord session) {
        return session.publicChildAgentsVersion() == 1 && settings.admitsPublicChildAgents()
                && supportsPublicChildAgents();
    }

    private boolean publicChildLaunchAvailable(SessionRecord session) {
        // Only a root launches children; the depth-1 child's own launch gate
        // stays closed even though it keeps the admitted execution surface.
        //
        // 日本語
        // 子を起動できるのはルートだけである。深さ 1 の子は受理済みの
        // 実行機能を維持するが、自身が子を起動する経路は有効にしない。
        return publicChildCapabilityAdmitted(session)
                && sessions.findChildLineage(session.tenantId(), session.sessionId()) == null;
    }

    private boolean foregroundOnly(SessionRecord session) {
        // D5′: an admitted public child Session (persisted version 1) keeps its
        // background surface on SSH — roots and depth-1 children alike. The
        // worker refuses a version-1 attach that carries foregroundOnly:true,
        // so this follows the persisted capability, NOT the mutable
        // workspace-child-agents-enabled switch: toggling that switch stops new
        // launches (publicChildLaunchAvailable) but must not strand an already
        // admitted Session's attach surface.
        // The external Shell lane is foreground-only by contract (#15512 slice
        // C): background Shell and monitor need their own evidence story. For
        // SSH, an admitted public child keeps the persisted background surface;
        // changing the mutable switch must not strand its attach surface.
        //
        // 日本語
        // D5′：受理済みの公開の子 Session（永続化バージョン 1）は
        // SSH でもバックグラウンド機能を維持する。ルートと深さ 1 の子の
        // 両方に適用する。ワーカーは foregroundOnly:true を
        // 持つバージョン 1 の接続を拒否するため、変更可能な
        // workspace-child-agents-enabled スイッチではなく、
        // 保存済みの機能に従う。そのスイッチで新規起動（publicChildLaunchAvailable）を
        // 止めても、受理済み Session の接続手段を失ってはならない。
        // 契約上、外部 Shell 経路はフォアグラウンド専用である（#15512
        // 段階 C）。バックグラウンド Shell とモニターには個別の
        // 検証根拠が必要である。SSH の受理済みの公開の子は保存済みの
        // バックグラウンド機能を保ち、設定変更後も接続可能でなければならない。
        return WorkspaceToolProfiles.isExternalShell(session.toolProfile())
                || sshWorkspace(session) && session.publicChildAgentsVersion() != 1;
    }

    private boolean sshWorkspace(SessionRecord session) {
        return session.workspace() != null && ssh != null
                && ssh.runtimeStorage(session.tenantId(), session.workspace().getStorageId()) != null;
    }

    private static String toolProfile(SessionRecord session) {
        if (session.workspace() == null) {
            return null;
        }
        if (session.toolProfile() == null || session.toolProfile().isBlank()) {
            throw new IllegalStateException("Hosted Workspace Session tool profile is missing");
        }
        return session.toolProfile();
    }

    private AgentDefinitionCompiler.Compiled compiledDefinition(SessionRecord session) {
        if (session.agentDefinitionDigest() == null || definitions == null) {
            return null;
        }
        return AgentDefinitionCompiler.fromPinnedContent(
                definitions.pinnedContent(session), session.workspace() != null,
                session.approvalMode(), session.toolProfile());
    }

    private Map<String, Object> agentDefinition(SessionRecord session,
            boolean create, AgentDefinitionCompiler.Compiled compiled) {
        if (session.agentDefinitionDigest() == null) {
            return null;
        }
        Map<String, Object> pin = new LinkedHashMap<>();
        pin.put("agentId", session.agentId());
        pin.put("revision", session.agentRevision());
        pin.put("digest", session.agentDefinitionDigest());
        if (!create) {
            return pin;
        }
        if (definitions == null || resources == null || !sessionStore.isEnabled()) {
            throw new IllegalStateException("Agent definitions require the Managed Session Store");
        }
        if (compiled.modelId() != null) {
            pin.put("model", Map.of("id", compiled.modelId()));
        }
        String instructions = compiled.instructions();
        if (instructions != null && !instructions.isEmpty()) {
            String workspace = session.workspace() == null ? workspaceId
                    : session.workspace().getWorkspaceId();
            var ref = resources.publishAgentInstructions(session.tenantId(),
                    workspace, session.sessionId(), instructions);
            pin.put("instructionsRef", Map.of("resourceId", ref.resourceId(),
                    "kind", ref.kind(), "schemaVersion", ref.schemaVersion(),
                    "byteLength", ref.byteLength(), "digest", ref.digest()));
        }
        if (!compiled.skills().isEmpty()) {
            String workspace = session.workspace().getWorkspaceId();
            var ref = resources.publishAgentSkills(session.tenantId(), workspace,
                    session.sessionId(), compiled.skills());
            pin.put("skillsRef", Map.of("resourceId", ref.resourceId(),
                    "kind", ref.kind(), "schemaVersion", ref.schemaVersion(),
                    "byteLength", ref.byteLength(), "digest", ref.digest()));
        }
        return pin;
    }

    private Map<String, Object> initialSelection(SessionRecord session) {
        return sessionSkills == null ? null : sessionSkills.initialSelection(session.tenantId(), session.sessionId());
    }

    private Map<String, Object> sessionSkillsRef(SessionRecord session, boolean create) {
        var skills = sessionSkills == null ? null : sessionSkills.snapshot(session.tenantId(), session.sessionId());
        if (skills == null) {
            return null;
        }
        if (!supportsSessionSkills()) {
            throw new IllegalStateException("The Hosted Harness does not support Session Skills");
        }
        byte[] bytes = AgentDefinitionExtensions.skillsBytes(skills);
        String digest = DigestUtils.sha256Hex(bytes);
        if (create) {
            resources.publishAgentSkills(session.tenantId(), session.workspace().getWorkspaceId(), session.sessionId(), skills);
        }
        return Map.of("resourceId", "agent-skills-" + digest, "kind", "managed-agent-skills", "schemaVersion", 1,
                "byteLength", bytes.length, "digest", digest);
    }

    private List<Map<String, Object>> mcpServers(SessionRecord session,
            AgentDefinitionCompiler.Compiled compiled) {
        if (compiled == null || WorkspaceToolProfiles.READ.equals(session.toolProfile())) {
            return null;
        }
        List<Map<String, Object>> pins = compiled.mcpServers();
        if (!pins.isEmpty() && WorkspaceToolProfiles.isPublicShell(session.toolProfile())
                && (!client().capabilities().getFeatures().contains("workspace-shell-mcp/1")
                        || !client().capabilities().getLifecycleV2Profiles().contains(session.toolProfile()))) {
            throw new IllegalStateException("Hosted Workspace Shell with MCP is unavailable");
        }
        return pins.isEmpty() ? null : pins;
    }

    private Map<String, Object> hookCatalog(AgentDefinitionCompiler.Compiled compiled) {
        return compiled == null ? null : compiled.hookCatalog();
    }

    private ManagedSessionStoreConnection managedSessionStore(
            SessionRecord session) {
        if (!sessionStore.isEnabled()) {
            return null;
        }
        String workspace = session.workspace() == null ? workspaceId
                : session.workspace().getWorkspaceId();
        ManagedSessionStoreConnection.Builder builder =
                ManagedSessionStoreConnection.builder()
                        .baseUri(URI.create(sessionStore.getBaseUrl()))
                        .tenantId(session.tenantId())
                        .workspaceId(workspace)
                        .writerId(client().capabilities().getBootId())
                        .leaseDuration(
                                sessionStore.getWriterLeaseDuration())
                        .allowInsecureHttp(
                                sessionStore.isAllowInsecureHttp());
        PoolCall call = placementCall(session.tenantId(), session.sessionId());
        if (call != null) {
            builder.writerToken(call.writerToken());
        } else if (credentials.isBound()) {
            builder.writerToken(credentials.issue(session.tenantId(), workspace, session.sessionId()));
        }
        return builder.build();
    }

    private HostedHarnessClient client() {
        HostedHarnessClient current = client;
        if (current != null) {
            return current;
        }
        // A ReentrantLock, not a monitor: the first build blocks on the
        // capabilities round trip, and callers waiting to enter a monitor
        // pin their virtual-thread carriers on JDK 21 while AQS waiters
        // unmount. Failing before construction still matters: building here
        // starts executors and a heartbeat that nothing would ever close
        // once close() has run.
        //
        // 日本語
        // モニターの代わりに ReentrantLock を使う。
        // 初回の構築では機能照会の往復を待つため、JDK 21 で
        // モニターへの進入を待つ仮想スレッドはキャリアに固定されるが、
        // AQS で待機する場合はアンマウントできる。構築前の拒否も必要である。
        // ここで構築するとエグゼキューターとハートビートが始まり、
        // close() の実行後ではそれらを閉じるものがなくなる。
        clientLock.lock();
        try {
            if (closed) {
                throw new IllegalStateException(
                        "Hosted Harness connector is closed");
            }
            current = client;
            if (current == null) {
                current = createClient();
                client = current;
            }
            return current;
        } finally {
            clientLock.unlock();
        }
    }

    // Package-private so the adoption race test substitutes the
    // replacement instead of standing up a live /capabilities call.
    //
    // 日本語
    // 引き継ぎの競合テストで /capabilities を実際に
    // 呼ばずに置き換え先を渡せるよう、パッケージプライベートとする。
    HostedHarnessClient createClient() {
        HostedHarnessClient created = HostedHarnessClient.builder()
                .baseUri(poolEndpoint == null ? URI.create(properties.getBaseUrl()) : poolEndpoint.baseUri())
                .sslContext(sslContext)
                .bearerToken(properties.getToken())
                .capabilityDigest(properties.getCapabilityDigest())
                .connectTimeout(properties.getConnectTimeout())
                .requestTimeout(properties.getRequestTimeout())
                .loadTimeout(properties.getLoadTimeout())
                .heartbeatInterval(properties.getHeartbeatInterval())
                .build();
        created.onAttachmentRetirement(this::retireNotifiedAttachment);
        if (poolEndpoint != null && (!poolBootId.equals(created.capabilities().getBootId())
                || !poolEndpoint.instanceId().equals(created.capabilities().getInstanceId()))) {
            created.close();
            throw new IllegalStateException("Assigned Harness incarnation changed");
        }
        return created;
    }

    /**
     * G3: instead of pinning every bound Session to one dead Harness
     * process, a live control plane adopts the next generation. The next
     * {@link #client()} call renegotiates, so a capability change fails
     * closed at the boundary instead of masking it. The clientLock only
     * guards the client handoff and never wraps the map churn (a
     * {@code ConcurrentHashMap.computeIfAbsent} bin lock is held across an
     * in-flight load, so clearing maps under the lock would invert the
     * lock order and could deadlock). {@link #client()} builds the
     * replacement under the same lock, so a renegotiation blocks other
     * Sessions' attaches for at most its connect + request timeouts —
     * bounded, unlike the in-flight load it replaced.
     * <p>
     * Cached Attachments re-mint on demand, and both branches evict by
     * boot identity rather than by clearing: only entries
     * minted under the boot now serving stay, so a stale ref cannot
     * retry-loop on itself, entries a concurrent rebuild already minted
     * survive, and Sessions the live client still heartbeats keep working.
     * Recovery markers follow their attachment, because a marker outliving
     * an evicted attachment is what makes the recovery path hand out a
     * null report.
     *
     * 日本語
     * G3：稼働中のコントロールプレーンは、紐付け済みのすべての Session を終了した Harness
     * プロセスに固定せず、次の世代を引き継ぐ。次の {@link #client()} がネゴシエーションをやり直し、
     * 機能の変化は境界で拒否され、見落とされない。clientLock はクライアントの引き渡しだけを保護し、
     * マップの変更まで囲まない。進行中の読み込みは {@code ConcurrentHashMap.computeIfAbsent} の
     * バケットロックを保持するので、clientLock の中でマップを消去するとロックの順序が
     * 逆転してデッドロックし得る。{@link #client()} が同じロックで代わりのクライアントを
     * 構築するので、再ネゴシエーションによってほかの Session の接続が待たされる時間は、
     * 接続と要求のタイムアウトの合計までに収まる。以前の進行中の読み込みのような無制限の待機はない。
     *
     * <p>キャッシュ済みの接続は必要に応じて再発行する。両方の分岐で全消去せず、起動時の識別情報に基づき除去し、
     * 現在の起動世代で発行された項目だけを残す。古い参照で再試行を繰り返すことがなく、並行する再構築がすでに発行した項目は残り、
     * 稼働中のクライアントがハートビートを送る Session は引き続き動作する。復旧マーカーも対応する接続と
     * 一緒に扱う。接続を除去した後にマーカーだけが残ると、復旧経路が null のレポートを返す原因になる。
     */
    private void adoptGeneration(HostedHarnessGenerationException error) {
        if (poolEndpoint != null) {
            return;
        }
        HostedHarnessClient stale = null;
        boolean dropped = false;
        // client() and close() hand the client over under the same lock, so
        // an adoption and a close never both take and close one client.
        //
        // 日本語
        // client() と close() は同じロックでクライアントを引き渡すので、
        // 引き継ぎとクローズが同じクライアントを両方で取得し、二重に閉じることはない。
        clientLock.lock();
        try {
            HostedHarnessClient current = client;
            if (current == null) {
                return;
            }
            if (!error.getActualBootId().equals(
                    current.capabilities().getBootId())) {
                client = null;
                stale = current;
                dropped = true;
            }
        } finally {
            clientLock.unlock();
        }
        // No map work under the clientLock: a computeIfAbsent bin lock is
        // held across an in-flight load elsewhere, so touching either map
        // while holding it inverts the lock order. Evicting by boot
        // identity instead of clearing also keeps whatever a concurrent
        // rebuild already minted under the generation now serving, and
        // dropping the markers of evicted entries keeps the two maps in
        // agreement (a marker outliving its attachment is what made the
        // recovery path hand out a null report).
        //
        // 日本語
        // clientLock の下ではマップを操作しない。
        // ほかの進行中の読み込みが computeIfAbsent の
        // バケットロックを保持するため、clientLock を
        // 持ったままいずれかのマップに触れると、ロックの取得順が逆になる。
        // 全消去せず起動時の識別情報で削除すれば、同じ現行世代で
        // 並行する再構築が発行した項目は残る。削除した項目のマーカーも
        // 取り除いて両方のマップを一致させる。接続より長くマーカーが残ったことが、
        // 復旧経路が null のレポートを返した原因である。
        String liveBootId = error.getActualBootId();
        attachments.forEach((key, ref) -> {
            if (!liveBootId.equals(ref.getHarnessBootId())) {
                removeAttachment(key, ref);
            }
        });
        mcpManagementAttachments.forEach((key, ref) -> {
            if (!liveBootId.equals(ref.getHarnessBootId())) {
                mcpManagementAttachments.remove(key, ref);
            }
        });
        if (dropped) {
            stale.close();
        }
    }

    private static DaemonApprovalMode parseApprovalMode(String value) {
        if (StringUtils.isBlank(value)) {
            return DaemonApprovalMode.YOLO;
        }
        try {
            return DaemonApprovalMode.valueOf(value.toUpperCase(Locale.ROOT)
                    .replace('-', '_'));
        } catch (IllegalArgumentException error) {
            throw new IllegalStateException(
                    "Unsupported Hosted Harness approval mode", error);
        }
    }

    private static final class AttachmentLock {
        private final ReentrantLock lock = new ReentrantLock();
        private int holders;
    }

    private record AttachmentKey(String tenantId, String sessionId, long placementEpoch) {
    }
}
