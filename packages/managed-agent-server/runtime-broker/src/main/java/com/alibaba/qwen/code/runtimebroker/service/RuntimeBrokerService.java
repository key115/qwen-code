package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.ExecutionReconciliation;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeExtensionCommandVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeStageStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.TerminalHoldAdmission;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.BindingContext;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedExtensionCommandProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedExtensionProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHoldFamily;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHookProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedMcpProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedMonitorProtocol;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.sameLease;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.failed;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.immutableMap;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.invalid;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.isDetachedCapture;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.isProtocolV3;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.isPublicationV3;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.mapFailure;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.mapStoreFailure;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.newScheduler;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.prepareExecutionReference;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.referenceString;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireDuration;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireOpen;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireSameSession;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.sameReceipt;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.sshNoStartReceipt;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unavailable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;

/** Repository-backed orchestration for the private Managed Runtime contract.
 * 内部向け Managed Runtime 契約の各処理を、リポジトリに保存した状態に基づいて調整する。
 */
public final class RuntimeBrokerService implements AutoCloseable, RuntimeBrokerOperations {
    /**
     * Floor for {@code v3ResultWindow}: refuses sub-second durations. The
     * managed-agent-server property declares {@code @DurationUnit(SECONDS)},
     * so a suffix-less override there binds as seconds and its startup
     * sweep warns on the bare number — always write the suffix. A consumer
     * binding its own {@code Duration} without that annotation gets Spring
     * Boot's millisecond default instead; this module performs no config
     * binding and runs no startup sweep, so such callers must validate
     * their own window.
     *
     * v3ResultWindow の下限。1 秒未満の期間は拒否する。managed-agent-server のプロパティには
     * DurationUnit(SECONDS) が指定され、単位なしの上書き値は秒として解釈される。起動時の検査でも単位
     * なしの数値に警告するため、常に単位の接尾辞を指定する。この注釈を持たずに独自の Duration
     * 設定をバインドする利用側では、Spring Boot の既定単位であるミリ秒になる。このモジュールは設定の
     * バインドも起動時の検査も行わないため、そのような利用側は自分で期間を検証する必要がある。
     */
    public static final Duration MIN_V3_RESULT_WINDOW = Duration.ofSeconds(1);
    private static final Duration DEFAULT_V3_RESULT_WINDOW =
            Duration.ofMinutes(30);

    private final HarnessSessionResolver sessionResolver;
    private RuntimeExtensionCommandVerifier extensionCommandVerifier;
    private volatile boolean mcpParking;
    private final RuntimeProvisioner provisioner;
    private final RuntimeTransport transport;
    private final RuntimeBindingRepository bindingRepository;
    private final RuntimeSessionRepository sessionRepository;
    private final ToolExecutionRepository executionRepository;
    private final RuntimePublicationVerifier publicationVerifier;
    private final String brokerOwnerId;
    private final Duration operationLeaseDuration;
    private final Duration dispatchLeaseDuration;
    private final Duration v3ResultWindow;
    private final Clock clock;
    private final Supplier<String> executionIdSupplier;
    private final ScheduledExecutorService scheduler;
    private final ScheduledExecutorService renewalScheduler;
    private final AtomicBoolean closed = new AtomicBoolean();
    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeBindingProvisioning bindingProvisioning;
    private final TerminalHolds terminalHolds;
    private final BackgroundProcessAdmission backgroundProcessAdmission;
    private final RuntimeDispatchPayloadAdmission payloadAdmission;
    private final RuntimeExecutionState executionState;
    private final RuntimeExecutionDispatcher executionDispatcher;
    private final RuntimeExecutionReconciler executionReconciler;
    private final RuntimeExecutionRecovery executionRecovery;
    private final RuntimeExecutionCancellation executionCancellation;
    private final RuntimeSessionRelease sessionRelease;
    private final RuntimeDrainCoordinator drainCoordinator;
    private final RuntimeHoldInventory holdInventory;
    private final RuntimeObservationCoordinator observationCoordinator;

    /**
     * H4b: the live physical Runtime binding of a Harness Session — how
     * the child result relay and the close cascade confirm the child
     * Session's Runtime identity and generation. {@code warm()} creates
     * the binding when the Hosted tool turn is constructed, so it exists
     * even for a child that finishes without ever acquiring a tool
     * Session. Only READY rows answer: a drained, lost, recovering or
     * released binding no longer holds the live Runtime it would pin.
     * "Latest" is the greatest READY binding id across the whole
     * traversal — the page a row lands on says nothing, and
     * {@code generation} is not consulted for the choice.
     *
     * H4b。Harness セッションが現在使用する実際の Runtime バインディング。子の結果を中継する処理と
     * 連鎖的なクローズ処理は、これを使って子セッションの Runtime の識別情報と世代を確認する。Hosted
     * のツールターンを構築するときに warm() がバインディングを作成するため、ツールセッションを一度も
     * 取得せず完了した子にも存在する。応答対象は READY 行だけである。ドレイン済み、消失、回復中、
     * 解放済みのバインディングでは、固定すべき稼働中の Runtime がすでに手元にない。
     * 「最新」は走査全体で READY なバインディング ID が最大のものを指す。どのページにあったかも
     * generation も選択には使わない。
     */
    public RuntimeBindingRecord findLatestBindingByHarnessSession(
            String tenantId, String harnessSessionId) {
        return bindingRegistry.findLatestBindingByHarnessSession(tenantId, harnessSessionId, true);
    }

    /**
     * The newest binding row of a Harness Session in ANY state — evidence
     * reads only: the close cascade's started proof and its repair's
     * dispatch identity. A RELEASED or LOST row still proves the child
     * once dispatched (and names the identity that dispatch committed),
     * while it can never warm a retry, so the repair-for-warmth read
     * above stays READY-only.
     *
     * 状態を問わず、Harness セッションの最も新しいバインディング行を返す。証拠を読む用途、
     * すなわち連鎖的なクローズ処理での起動済みの確認と、その修復処理でのディスパッチ識別情報の取得に
     * 限る。RELEASED や LOST の行も子がかつてディスパッチされた証拠となり、そこでコミットした識別
     * 情報を示す。ただし再試行用に Runtime を準備する根拠にはならないので、上の修復用の準備状況照会
     * では READY のみを対象とする。
     */
    public RuntimeBindingRecord findLatestBindingByHarnessSessionAnyState(
            String tenantId, String harnessSessionId) {
        return bindingRegistry.findLatestBindingByHarnessSession(tenantId, harnessSessionId, false);
    }

    public RuntimeBrokerService(HarnessSessionResolver sessionResolver,
            RuntimeProvisioner provisioner, RuntimeTransport transport,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            String brokerOwnerId, Duration operationLeaseDuration,
            Duration dispatchLeaseDuration) {
        this(sessionResolver, provisioner, transport, bindingRepository,
                sessionRepository, executionRepository, brokerOwnerId,
                operationLeaseDuration, dispatchLeaseDuration, null,
                DEFAULT_V3_RESULT_WINDOW, Clock.systemUTC(),
                () -> UUID.randomUUID().toString(), newScheduler(),
                newRenewalScheduler());
    }

    public RuntimeBrokerService(HarnessSessionResolver sessionResolver,
            RuntimeProvisioner provisioner, RuntimeTransport transport,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            String brokerOwnerId, Duration operationLeaseDuration,
            Duration dispatchLeaseDuration,
            RuntimePublicationVerifier publicationVerifier) {
        this(sessionResolver, provisioner, transport, bindingRepository,
                sessionRepository, executionRepository, brokerOwnerId,
                operationLeaseDuration, dispatchLeaseDuration, publicationVerifier,
                DEFAULT_V3_RESULT_WINDOW, Clock.systemUTC(),
                () -> UUID.randomUUID().toString(), newScheduler(),
                newRenewalScheduler());
    }

    public RuntimeBrokerService(HarnessSessionResolver sessionResolver,
            RuntimeProvisioner provisioner, RuntimeTransport transport,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            String brokerOwnerId, Duration operationLeaseDuration,
            Duration dispatchLeaseDuration,
            RuntimePublicationVerifier publicationVerifier,
            Duration v3ResultWindow) {
        this(sessionResolver, provisioner, transport, bindingRepository,
                sessionRepository, executionRepository, brokerOwnerId,
                operationLeaseDuration, dispatchLeaseDuration, publicationVerifier,
                v3ResultWindow, Clock.systemUTC(),
                () -> UUID.randomUUID().toString(), newScheduler(),
                newRenewalScheduler());
    }

    RuntimeBrokerService(HarnessSessionResolver sessionResolver,
            RuntimeProvisioner provisioner, RuntimeTransport transport,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            String brokerOwnerId, Duration operationLeaseDuration,
            Duration dispatchLeaseDuration, Clock clock,
            Supplier<String> executionIdSupplier) {
        this(sessionResolver, provisioner, transport, bindingRepository,
                sessionRepository, executionRepository, brokerOwnerId,
                operationLeaseDuration, dispatchLeaseDuration, null,
                DEFAULT_V3_RESULT_WINDOW, clock, executionIdSupplier, newScheduler(), newRenewalScheduler());
    }

    private RuntimeBrokerService(HarnessSessionResolver sessionResolver,
            RuntimeProvisioner provisioner, RuntimeTransport transport,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            String brokerOwnerId, Duration operationLeaseDuration,
            Duration dispatchLeaseDuration,
            RuntimePublicationVerifier publicationVerifier,
            Duration v3ResultWindow, Clock clock,
            Supplier<String> executionIdSupplier,
            ScheduledExecutorService scheduler,
            ScheduledExecutorService renewalScheduler) {
        if (sessionResolver == null || provisioner == null
                || transport == null || bindingRepository == null
                || sessionRepository == null || executionRepository == null
                || clock == null || executionIdSupplier == null
                || scheduler == null || renewalScheduler == null) {
            throw new IllegalArgumentException(
                    "service dependencies are required");
        }
        this.brokerOwnerId = BrokerValues.requireWorkerOwner(brokerOwnerId,
                "brokerOwnerId");
        this.operationLeaseDuration = requireDuration(
                operationLeaseDuration, "operationLeaseDuration");
        this.dispatchLeaseDuration = requireDuration(
                dispatchLeaseDuration, "dispatchLeaseDuration");
        this.v3ResultWindow = requireDuration(v3ResultWindow,
                "v3ResultWindow");
        if (this.v3ResultWindow.compareTo(MIN_V3_RESULT_WINDOW) < 0) {
            // In managed-agent-server a suffix-less override binds as
            // seconds, so the floor refuses only sub-second values; a
            // stale milliseconds-style override passes as that many
            // seconds. Refuse values below a floor no intended
            // configuration lands under.
            // managed-agent-server の単位なし上書き値は秒として解釈されるため、この下限で拒否されるのは 1
            // 秒未満の値だけである。古いミリ秒指定のつもりで単位なしの数を渡すと、その秒数として通る。
            // 想定した設定値が決して下回らない値を下限として、それ未満を拒否する。
            throw new IllegalArgumentException(
                    "v3ResultWindow must be at least "
                            + MIN_V3_RESULT_WINDOW);
        }
        this.sessionResolver = sessionResolver;
        this.provisioner = provisioner;
        this.transport = transport;
        this.bindingRepository = bindingRepository;
        this.sessionRepository = sessionRepository;
        this.executionRepository = executionRepository;
        this.publicationVerifier = publicationVerifier;
        this.clock = clock;
        this.executionIdSupplier = executionIdSupplier;
        this.scheduler = scheduler;
        this.renewalScheduler = renewalScheduler;
        this.holdInventory = new RuntimeHoldInventory(executionRepository, sessionRepository);
        this.bindingRegistry = new RuntimeBindingRegistry(bindingRepository, provisioner,
                sessionRepository, sessionResolver, this.brokerOwnerId, this.operationLeaseDuration, clock);
        this.bindingProvisioning = new RuntimeBindingProvisioning(bindingRegistry, bindingRepository,
                sessionRepository, executionRepository, provisioner, transport, this.brokerOwnerId,
                this.operationLeaseDuration, clock, scheduler, closed, this::newBindingRenewal);
        this.terminalHolds = new TerminalHolds(this, bindingRegistry, bindingRepository,
                sessionRepository, executionRepository, clock, closed);
        this.backgroundProcessAdmission = new BackgroundProcessAdmission(bindingRepository,
                sessionRepository, executionRepository);
        this.payloadAdmission = new RuntimeDispatchPayloadAdmission(publicationVerifier,
                executionRepository, clock);
        this.executionState = new RuntimeExecutionState(bindingRepository, sessionRepository, executionRepository,
                this.brokerOwnerId, this.dispatchLeaseDuration, clock);
        this.executionDispatcher = new RuntimeExecutionDispatcher(bindingRegistry, executionState,
                bindingRepository, sessionRepository, executionRepository, provisioner, transport,
                publicationVerifier, this.brokerOwnerId, this.dispatchLeaseDuration, this.v3ResultWindow,
                clock, scheduler, renewalScheduler, closed);
        this.executionReconciler = new RuntimeExecutionReconciler(bindingRegistry, executionState, executionRepository,
                provisioner, transport, publicationVerifier, this.operationLeaseDuration, clock, scheduler, closed,
                new ExecutionObservationCooldown(clock, scheduler));
        this.executionRecovery = new RuntimeExecutionRecovery(bindingRegistry, executionState, executionRepository,
                sessionRepository, transport, executionReconciler, closed);
        this.executionCancellation = new RuntimeExecutionCancellation(bindingRegistry, executionState, executionRepository,
                transport, publicationVerifier, executionDispatcher, scheduler, this.operationLeaseDuration, closed);
        this.sessionRelease = new RuntimeSessionRelease(bindingRepository, sessionRepository, executionRepository,
                provisioner, transport, bindingRegistry, executionRecovery);
        this.drainCoordinator = new RuntimeDrainCoordinator(bindingRegistry, bindingRepository, sessionRepository,
                executionRepository, provisioner, transport, bindingProvisioning, executionRecovery,
                executionDispatcher, sessionRelease, this.brokerOwnerId, this.operationLeaseDuration,
                clock, closed, this::newBindingRenewal);
        this.observationCoordinator = new RuntimeObservationCoordinator(sessionResolver, bindingRegistry,
                bindingProvisioning, bindingRepository, sessionRepository, provisioner, transport,
                executionRecovery, this.brokerOwnerId, clock, closed);
        this.executionRecovery.setAdoptedSessionLookup(observationCoordinator::requireOrAdoptReadySession);
    }

    public void configureStageStore(RuntimeStageStore stageStore) {
        observationCoordinator.configureStageStore(stageStore, null, null, -1, -1L);
    }

    public void configureStageStore(RuntimeStageStore stageStore,
            Duration claimLease, Duration scanInterval, int longPollWaitMs, long attachedCooldownMs) {
        observationCoordinator.configureStageStore(
                stageStore, claimLease, scanInterval, longPollWaitMs, attachedCooldownMs);
    }

    public CompletionStage<Void> runObservationScanOnce() {
        return observationCoordinator.runScanOnce();
    }

    private BindingRenewal newBindingRenewal(RuntimeBindingRecord claimed) {
        return new BindingRenewal(claimed, bindingRepository, executionRepository,
                bindingRegistry, sessionRelease, brokerOwnerId, operationLeaseDuration,
                clock, closed, renewalScheduler);
    }

    public boolean supportsDrainedStop() {
        return provisioner.supportsDrainedStop();
    }

    public boolean supportsDrainedStopKind(String kind) {
        return provisioner.supportsDrainedStopKind(kind);
    }

    public boolean supportsDrainedStop(RuntimeBindingRecord binding) {
        return provisioner.supportsDrainedStop(binding);
    }

    public void requestHarnessDrain(String tenantId, String harnessSessionId) {
        requireOpen(closed);
        bindingRepository.requestHarnessDrain(tenantId, harnessSessionId);
    }

    public CompletionStage<Void> drainHarnessSession(String tenantId, String harnessSessionId) {
        return drainCoordinator.drainHarnessSession(tenantId, harnessSessionId);
    }

    public CompletionStage<Void> drainHarnessResources(String tenantId, String harnessSessionId,
            RuntimeLifecycleAuthority authority, boolean stoppedOnly) {
        return drainCoordinator.drainHarnessResources(tenantId, harnessSessionId, authority, stoppedOnly);
    }

    public CompletionStage<Void> prepareHarnessResources(String tenantId, String harnessSessionId,
            RuntimeLifecycleAuthority authority) {
        return drainCoordinator.prepareHarnessResources(tenantId, harnessSessionId, authority);
    }

    public CompletionStage<Void> retireStorageBinding(String tenantId, String storageId,
            String operationId, String bindingId, long generation) {
        return drainCoordinator.retireStorageBinding(tenantId, storageId, operationId, bindingId, generation);
    }

    public CompletionStage<RuntimeBindingRecord> warm(String harnessSessionId) {
        return warm(harnessSessionId, null);
    }

    public CompletionStage<RuntimeScope> capabilities(
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        return capabilitiesContext(harnessSessionId, authority).thenApply(HarnessSessionResolver.Capabilities::scope);
    }

    @Override
    public CompletionStage<HarnessSessionResolver.Capabilities> capabilitiesContext(String harnessSessionId, RuntimeLifecycleAuthority authority) {
        requireOpen(closed);
        return RuntimeBrokerSupport.resolveCapabilities(sessionResolver, harnessSessionId, authority);
    }

    public CompletionStage<List<Map<String, Object>>> mcpDefinitions(String harnessSessionId, String runtimeSessionId) {
        requireOpen(closed);
        String harnessId = BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId");
        return resolveScope(harnessId, true, null).thenCompose(scope -> {
            bindingRepository.requireHarnessAdmission(scope, harnessId, null);
            RuntimeSessionRecord owner = McpOwners.resolve(sessionRepository, scope, harnessId, runtimeSessionId);
            CompletionStage<RuntimeBindingRecord> selected;
            if (owner != null) {
                RuntimeBindingRecord original = bindingRepository.findById(owner.getBindingId());
                if (!owner.getSession().getHarnessSessionId().equals(harnessId)
                        || !owner.getSession().getScope().equals(scope) || owner.getState() != RuntimeSessionRecord.State.READY
                        || original == null || original.getGeneration() != owner.getRuntimeGeneration()
                        || original.getState() != RuntimeBindingRecord.State.READY || original.isDrainRequested()
                        || !original.getRequest().getScope().equals(scope)) {
                    throw conflict("managed_mcp_owner_unavailable", "The original MCP Runtime is unavailable.");
                }
                selected = bindingRegistry.matchingLiveBinding(original) == null
                        ? bindingProvisioning.recoverBinding(original.getBindingId(), original.getGeneration(), true)
                        : CompletableFuture.completedFuture(original);
                selected = selected.thenApply(record -> {
                    if (!record.sameIdentity(original) || record.getGeneration() != original.getGeneration()) {
                        throw conflict("managed_mcp_owner_unavailable", "The original MCP Runtime changed.");
                    }
                    return record;
                });
            } else {
                RuntimeProvisionRequest request = provisionRequest(scope, harnessId);
                RuntimeBindingRecord existing = bindingRepository.findOrCreate(request);
                if (existing.getState() != RuntimeBindingRecord.State.READY
                        && existing.getState() != RuntimeBindingRecord.State.PROVISIONING) {
                    throw conflict("managed_mcp_owner_unavailable", "The selected MCP Runtime is unavailable.");
                }
                selected = bindingProvisioning.ensureBinding(request).thenApply(BindingContext::record);
            }
            return selected.thenCompose(record -> {
                RuntimeBindingRecord current = bindingRepository.findById(record.getBindingId());
                if (current == null || !current.sameIdentity(record) || current.getGeneration() != record.getGeneration()
                        || current.getState() != RuntimeBindingRecord.State.READY || current.isDrainRequested()) {
                    throw conflict("managed_mcp_owner_unavailable", "The selected MCP Runtime changed.");
                }
                bindingRegistry.requireLiveBinding(current);
                if (!provisioner.isUsable(current.getLease())) {
                    throw unavailable("managed_mcp_owner_unavailable", "The selected MCP Runtime is not alive.");
                }
                bindingRepository.requireHarnessAdmission(current.getRequest(), scope, harnessId, null);
                return transport.mcpDefinitions(current);
            });
        });
    }

    public CompletionStage<Map<String, Object>> extensionControl(String harnessSessionId, String expectedBindingId,
            Long expectedGeneration, Map<String, Object> operation) {
        requireOpen(closed);
        String harnessId = BrokerValues.requirePathSafe(BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId"), "harnessSessionId");
        Map<String, Object> immutable = immutableMap(operation, "extension operation");
        ManagedExtensionProtocol.validateOperation(immutable);
        boolean recovery = ManagedExtensionProtocol.isRecovery(immutable);
        boolean status = "extension-status".equals(immutable.get("kind")) || "extension-skill-candidates".equals(immutable.get("kind"));
        if ((expectedBindingId == null) != (expectedGeneration == null) || expectedBindingId == null && !status) {
            throw invalid("runtime_control_operation_invalid", "Extension mutations require the original Runtime identity.");
        }
        return resolveScope(harnessId, !recovery, null).thenCompose(scope -> {
            if (!ManagedExtensionExecutionProfile.admits(scope.getCapabilityDigest())) {
                throw conflict("managed_extension_unavailable", "The selected Runtime profile does not support extensions.");
            }
            RuntimeBindingRecord original;
            if (expectedBindingId != null) {
                original = bindingRepository.findById(expectedBindingId);
            } else if ("workspace".equals(scope.getIsolationClass())) {
                // A shared binding has no isolation key to scan by; its slot is
                // keyed by the full placement request. Like the session scan, an
                // identity-free probe only resolves a READY, undrained owner and
                // never provisions one.
                // 共有バインディングには走査に使える分離キーがなく、スロットのキーは配置要求全体から決める。
                // セッションの走査と同じく、識別情報を指定しない照会は READY でドレインされていない所有者
                // だけを解決し、新たな所有者のプロビジョニングは行わない。
                RuntimeBindingRecord active = bindingRepository.findActive(provisionRequest(scope, harnessId));
                if (active == null || active.getState() != RuntimeBindingRecord.State.READY || active.isDrainRequested()) {
                    throw conflict("managed_extension_owner_unavailable", "The original extension Runtime is unavailable or ambiguous.");
                }
                original = active;
            } else {
                RuntimeBindingRecord found = null;
                String after = null;
                for (;;) {
                    var candidates = bindingRepository.findByHarnessSession(scope.getTenantId(), harnessId, after, 100);
                    for (var candidate : candidates) {
                        if (candidate.getState() == RuntimeBindingRecord.State.READY && !candidate.isDrainRequested()
                                && candidate.getRequest().getScope().equals(scope)) {
                            if (found != null) {
                                throw conflict("managed_extension_owner_unavailable", "The original extension Runtime is ambiguous.");
                            }
                            found = candidate;
                        }
                    }
                    if (candidates.size() < 100) {
                        break;
                    }
                    after = candidates.getLast().getBindingId();
                }
                if (found == null) {
                    throw conflict("managed_extension_owner_unavailable", "The original extension Runtime is unavailable or ambiguous.");
                }
                original = found;
            }
            boolean shared = original != null && HarnessOwnership.sharesRuntimeSessions(original.getRequest());
            if (original == null || expectedGeneration != null && original.getGeneration() != expectedGeneration
                    || !original.getRequest().getScope().equals(scope)
                    || !shared && (!harnessId.equals(original.getRequest().getIsolationKey())
                            || !"session".equals(original.getRequest().getScope().getIsolationClass()))
                    || original.getLease() == null
                    || original.getState() != RuntimeBindingRecord.State.READY
                    && !(recovery && original.getState() == RuntimeBindingRecord.State.DRAINING)
                    || !recovery && original.isDrainRequested()) {
                throw conflict("managed_extension_owner_unavailable", "The original extension Runtime changed.");
            }
            if (recovery) {
                bindingRepository.requireHarnessRecovery(original.getRequest(), scope, harnessId, null);
            } else {
                bindingRepository.requireHarnessAdmission(original.getRequest(), scope, harnessId, null);
            }
            return observeExtensionOwner(original).thenCompose(ignored -> {
                requireExtensionOwner(original, recovery);
                return transport.extensionControl(original, harnessId, immutable);
            }).thenApply(result -> {
                requireExtensionOwner(original, recovery);
                return Map.of("protocolVersion", 1, "harnessSessionId", harnessId,
                        "scope", Map.of("tenantId", scope.getTenantId(), "workspaceId", scope.getWorkspaceId(),
                                "workspaceGeneration", scope.getWorkspaceGeneration(), "isolationClass", scope.getIsolationClass(),
                                "capabilityDigest", scope.getCapabilityDigest()),
                        "runtime", Map.of("bindingId", original.getBindingId(), "generation", Long.toString(original.getGeneration())),
                        "result", result);
            });
        });
    }

    private void requireExtensionOwner(RuntimeBindingRecord original, boolean recovery) {
        RuntimeBindingRecord current = bindingRepository.findById(original.getBindingId());
        if (current == null || !current.sameIdentity(original) || current.getLease() == null
                || !sameLease(current.getLease(), original.getLease())
                || current.getState() != RuntimeBindingRecord.State.READY
                && !(recovery && current.getState() == RuntimeBindingRecord.State.DRAINING)
                || !recovery && current.isDrainRequested()) {
            throw conflict("managed_extension_owner_unavailable", "The original extension Runtime changed.");
        }
    }

    private CompletionStage<Void> observeExtensionOwner(RuntimeBindingRecord original) {
        if (bindingRegistry.matchingLiveBinding(original) != null && provisioner.isUsable(original.getLease())) {
            return CompletableFuture.completedFuture(null);
        }
        if (original.getProvisionSeed() == null || original.getResourceHandle() == null) {
            return failed(conflict("managed_extension_owner_unavailable", "The original extension Runtime cannot be observed."));
        }
        return safeStage(() -> provisioner.reconcile(original.getRequest(), original.getProvisionSeed(),
                original.getResourceHandle(), original.getLease())).thenCompose(observation -> {
                    RuntimeLease lease = original.getLease();
                    if (observation == null || observation.getOutcome() != RuntimeObservation.Outcome.READY
                            || !observation.matchesRuntime(original.getResourceHandle(), lease)) {
                        throw conflict("managed_extension_owner_unavailable", "The original extension Runtime cannot be observed.");
                    }
                    return safeStage(() -> transport.attest(lease, original.getRequest(), original.getProvisionSeed()))
                            .thenAccept(attestation -> {
                                if (!RuntimeBrokerSupport.validAttestation(attestation, lease, original.getProvisionSeed(), original.getRequest())) {
                                    throw conflict("managed_extension_owner_unavailable", "The original extension Runtime identity changed.");
                                }
                            });
                });
    }

    public CompletionStage<RuntimeBindingRecord> warm(String harnessSessionId, RuntimeLifecycleAuthority authority) {
        requireOpen(closed);
        String harnessId = BrokerValues.requirePathSafe(
                BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId"),
                "harnessSessionId");
        return resolveScope(harnessId, true, authority)
                .thenCompose(scope -> bindingProvisioning.ensureBinding(
                        provisionRequest(scope, harnessId)))
                .thenApply(BindingContext::record);
    }

    public String runtimeProvisionerKind(RuntimeSessionRecord record) {
        return bindingRegistry.runtimeProvisionerKind(record);
    }

    /** Lets Harnesses park MCP owners; only a deployment that reclaims them may call this.
     * Harness が MCP 所有者を待機状態に置けるようにする。待機中の所有者を回収するデプロイ環境で
     * のみ呼び出せる。
     */
    public void enableMcpParking() {
        mcpParking = true;
    }

    /** External storage has one holder, so a parked owner would exclude every rival.
     * 外部ストレージの保有者は一人に限られるため、所有者が待機したままでは他の候補がすべて締め出さ
     * れる。
     */
    public boolean mcpParkable(RuntimeSessionRecord record) {
        RuntimeBindingRecord binding = mcpParking ? bindingRepository.findById(record.getBindingId()) : null;
        return binding != null && binding.getRequest().isManagedContext()
                && !WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest());
    }

    @Override
    public CompletionStage<Boolean> reclaimParkedMcp(String bindingId, long generation,
            String runtimeSessionId, BooleanSupplier parked) {
        requireOpen(closed);
        RuntimeBindingRecord binding = bindingRepository.findById(bindingId);
        BindingContext live = binding == null || binding.getGeneration() != generation
                ? null : bindingRegistry.matchingLiveBinding(binding);
        RuntimeSessionRecord saved = live == null
                ? null : sessionRepository.findById(binding.getRequest().getScope(), runtimeSessionId);
        if (saved == null || saved.getState() != RuntimeSessionRecord.State.READY
                || !bindingId.equals(saved.getBindingId()) || saved.getRuntimeGeneration() != generation) {
            return CompletableFuture.completedFuture(false);
        }
        CompletableFuture<SessionContext> adopted = new CompletableFuture<>();
        var existing = bindingRegistry.registerSession(runtimeSessionId, adopted);
        if (existing == null) {
            safeStage(() -> executionRecovery.scanExecutions(
                    new SessionContext(saved.getSession(), binding, live.lease()), saved, null))
                    .whenComplete((context, error) -> {
                        if (error == null) {
                            adopted.complete(context);
                        } else {
                            bindingRegistry.removeSession(runtimeSessionId, adopted);
                            adopted.completeExceptionally(unwrap(error));
                        }
                    });
        }
        return (existing == null ? adopted : existing).thenCompose(context -> context.binding().sameIdentity(binding)
                ? reclaimParkedMcp(context, parked) : CompletableFuture.completedFuture(false));
    }

    // Connections close before the mount is handed back, so a stdio server
    // never writes to storage it no longer holds. A successor's acquire
    // replaces this claim, which makes the handback refuse.
    // マウントを返す前に接続を閉じるので、stdio サーバーがすでに手放したストレージに書き込むことは
    // ない。後継の取得処理がこの操作権を置き換えると、古い操作権による返却は拒否される。
    private CompletionStage<Boolean> reclaimParkedMcp(SessionContext context, BooleanSupplier parked) {
        String claim = UUID.randomUUID().toString();
        String previous;
        context.lock();
        try {
            previous = context.mountClaim();
            context.mountClaim(claim);
        } finally {
            context.unlock();
        }
        // Background work owns the mount until it ends. The observe-only sweep
        // settles runs that already ended (without the observation capability
        // nothing else does), then a row still active refuses BEFORE the
        // transport closes any connection, so a live run keeps its stdio
        // servers and its storage.
        // バックグラウンド処理は終了するまでマウントを所有する。観測だけを行う走査で、すでに終了した実行
        // を確定する。観測機能がない場合、他にこれを行う処理はない。その後もアクティブな行があれば、
        // 通信層が接続を 1 本でも閉じる前に拒否するので、稼働中の実行は stdio サーバーとストレージを維持
        // できる。
        CompletionStage<Boolean> reclaimed = !parked.getAsBoolean()
                ? CompletableFuture.completedFuture(false)
                : safeStage(() -> executionRecovery.settleUnprovenBackgroundRows(context, false)).thenCompose(swept ->
                        executionRepository.hasActiveByRuntimeSession(
                                context.binding().getBindingId(), context.binding().getGeneration(),
                                context.session().getRuntimeSessionId())
                                ? CompletableFuture.completedFuture(false)
                                : safeStage(() -> transport.reclaimMcp(context.lease(), context.session()))
                                        .thenCompose(ignored -> !parked.getAsBoolean()
                                                ? CompletableFuture.completedFuture(false)
                                                : executionRecovery.releaseMountAfterSweep(context, claim,
                                                        context.session().getRuntimeSessionId())));
        return reclaimed.whenComplete((released, error) -> {
            context.lock();
            try {
                if (!Boolean.TRUE.equals(released) && claim.equals(context.mountClaim())) {
                    context.mountClaim(previous);
                }
            } finally {
                context.unlock();
            }
        });
    }

    public CompletionStage<RuntimeSessionRecord> acquire(
            String harnessSessionId, String runtimeSessionId,
            String turnKind) {
        return acquire(harnessSessionId, runtimeSessionId, turnKind, null);
    }

    public CompletionStage<RuntimeSessionRecord> acquire(String harnessSessionId, String runtimeSessionId,
            String turnKind, RuntimeLifecycleAuthority authority) {
        return acquire(harnessSessionId, runtimeSessionId, turnKind, authority, null);
    }

    /**
     * Acquires the Runtime Session and records {@code mountClaimId} as the
     * claim a later {@link #releaseMount} must name: any later acquire of
     * the same identity supersedes it, so a stale mount handback can never
     * free the mount of a turn that re-drove this Session. A mount handed
     * back earlier is claimed again here, never left to fail every tool.
     *
     * Runtime セッションを取得し、後で releaseMount に渡す必要がある操作権として mountClaimId
     * を記録する。同じ識別情報を後から取得すると操作権が置き換わるため、古い操作権で、このセッション
     * を再駆動したターンのマウントを返却することはできない。以前返却したマウントはここで再び確保し、
     * すべてのツールが失敗する状態のままにしない。
     */
    public CompletionStage<RuntimeSessionRecord> acquire(String harnessSessionId, String runtimeSessionId,
            String turnKind, RuntimeLifecycleAuthority authority, String mountClaimId) {
        requireOpen(closed);
        String harnessId = BrokerValues.requirePathSafe(
                BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId"),
                "harnessSessionId");
        String runtimeId = BrokerValues.requirePathSafe(
                BrokerValues.requireRuntimeSessionId(runtimeSessionId, "runtimeSessionId"),
                "runtimeSessionId");
        CompletableFuture<SessionContext> current = bindingRegistry.session(runtimeId);
        if (current != null) {
            return current.thenCompose(context -> {
                RuntimeSessionRecord record;
                context.lock();
                try {
                    bindingRepository.requireHarnessAdmission(context.binding().getRequest(),
                            context.session().getScope(), harnessId, authority);
                    requireSameSession(context.session(), new RuntimeSession(harnessId,
                            runtimeId, turnKind, context.session().getScope()));
                    record = requireAcquireSessionRecord(context);
                    context.mountClaim(mountClaimId);
                } finally {
                    context.unlock();
                }
                return reclaimMount(context, record);
            });
        }
        // A Runtime Session this process does not hold yet admits new work
        // (ensureBinding can provision a Runtime), so it takes the admission
        // resolve like warm; release and reconcile stay off the fence.
        // このプロセスがまだ保持していない Runtime セッションの取得は、新たな処理の受付に当たる。
        // ensureBinding で Runtime をプロビジョニングする可能性があるため、warm と同様に受付時の解決経路
        // を通る。解放と照合はこのフェンスの対象外である。
        return resolveScope(harnessId, true, authority).thenCompose(scope -> {
            RuntimeSession session = new RuntimeSession(harnessId,
                    runtimeId, turnKind, scope);
            return acquireSession(session, mountClaimId);
        });
    }

    public CompletionStage<RuntimeSessionRecord> acquireRecovery(String harnessSessionId, String runtimeSessionId,
            String bindingId, long generation) {
        return acquireRecovery(harnessSessionId, runtimeSessionId, bindingId, generation, null);
    }

    public CompletionStage<RuntimeSessionRecord> acquireRecovery(String harnessSessionId, String runtimeSessionId,
            String bindingId, long generation, RuntimeLifecycleAuthority authority) {
        return acquireRecovery(harnessSessionId, runtimeSessionId, bindingId, generation, authority, null);
    }

    public CompletionStage<RuntimeSessionRecord> acquireRecovery(String harnessSessionId, String runtimeSessionId,
            String bindingId, long generation, RuntimeLifecycleAuthority authority, String mountClaimId) {
        requireOpen(closed);
        RuntimeBindingRecord original = bindingRepository.findById(bindingId);
        boolean shared = original != null && HarnessOwnership.sharesRuntimeSessions(original.getRequest());
        if (original == null || original.getGeneration() != generation
                || !shared && (!harnessSessionId.equals(original.getRequest().getIsolationKey())
                        || !"session".equals(original.getRequest().getScope().getIsolationClass()))
                || original.getState() != RuntimeBindingRecord.State.READY) {
            return failed(conflict("workspace_close_identity_unverified", "Original Hook Runtime is unavailable"));
        }
        bindingRepository.requireHarnessRecovery(original.getRequest(), original.getRequest().getScope(),
                harnessSessionId, authority);
        RuntimeSessionRecord saved = sessionRepository.findById(original.getRequest().getScope(), runtimeSessionId);
        if (saved == null || !harnessSessionId.equals(saved.getSession().getHarnessSessionId())
                || !bindingId.equals(saved.getBindingId()) || saved.getRuntimeGeneration() != generation
                || saved.getState() != RuntimeSessionRecord.State.READY) {
            return failed(conflict("workspace_close_identity_unverified", "Original Hook Session is unavailable"));
        }
        CompletionStage<RuntimeBindingRecord> recovered = bindingRegistry.matchingLiveBinding(original) == null
                ? bindingProvisioning.recoverBinding(bindingId, generation, true) : CompletableFuture.completedFuture(original);
        return recovered.thenCompose(record -> {
            if (record.getState() != RuntimeBindingRecord.State.READY || !record.sameIdentity(original)) {
                throw conflict("workspace_close_identity_unverified", "Original Hook Runtime cannot be recovered");
            }
            BindingContext live = bindingRegistry.requireLiveBinding(record);
            var context = CompletableFuture.completedFuture(new SessionContext(saved.getSession(), record, live.lease()));
            var existing = bindingRegistry.registerSession(runtimeSessionId, context);
            SessionContext selected = context.join();
            if (existing != null) {
                if (!existing.isDone() || existing.isCompletedExceptionally()) {
                    throw conflict("workspace_close_identity_unverified", "Original Hook Session is not attested in this Broker");
                }
                selected = existing.join();
                requireSameSession(selected.session(), saved.getSession());
                if (!selected.binding().sameIdentity(original)) {
                    throw conflict("workspace_close_identity_unverified", "Hook Runtime identity changed");
                }
            }
            selected.mountClaim(mountClaimId);
            return reclaimMount(selected, saved);
        });
    }

    // A recovery-blocked turn may have handed the mount back (#13800); the
    // Session that acquires this identity again needs it held, or every
    // tool and recovery control would answer workspace_busy. The claim is
    // holder-conditioned, so a mount still held is left as it is and one a
    // rival took answers the retryable busy refusal.
    // 回復がブロックされたターンはすでにマウントを返却している場合がある（#13800）。
    // 同じ識別情報を再取得するセッションにはマウントが必要で、なければどのツールや回復操作も
    // workspace_busy になる。要求は保持者に応じて処理するので、引き続き保持していればそのままとし、
    // 競合相手が取得していれば再試行可能な使用中の拒否を返す。
    private CompletionStage<RuntimeSessionRecord> reclaimMount(SessionContext context,
            RuntimeSessionRecord record) {
        return safeStage(() -> transport.reclaimMount(context.lease(), context.session()))
                .thenApply(ignored -> record);
    }

    public CompletionStage<RuntimeScope> authorizeLifecycle(String harnessSessionId, RuntimeLifecycleAuthority authority) {
        if (authority == null) {
            return failed(conflict("runtime_lifecycle_authority_required", "Lifecycle authority is required"));
        }
        return resolveScope(harnessSessionId, authority).thenApply(scope -> {
            bindingRepository.requireHarnessAdmission(scope, harnessSessionId, authority);
            return scope;
        });
    }

    public void configureExtensionCommandVerifier(RuntimeExtensionCommandVerifier verifier) {
        this.extensionCommandVerifier = Objects.requireNonNull(verifier, "verifier");
    }

    public CompletionStage<Object> control(String harnessSessionId,
            String runtimeSessionId, Map<String, Object> operation) {
        return control(harnessSessionId, runtimeSessionId, operation, null);
    }

    public CompletionStage<Object> control(String harnessSessionId,
            String runtimeSessionId, Map<String, Object> operation, RuntimeLifecycleAuthority authority) {
        requireOpen(closed);
        Map<String, Object> immutable = immutableMap(operation,
                "operation");
        if (ManagedExtensionProtocol.isOperation(immutable)) {
            throw invalid("runtime_control_operation_invalid", "Extensions require the metadata control route.");
        }
        if (!ManagedMcpProtocol.isOperation(immutable) && !ManagedHookProtocol.isOperation(immutable)
                && !ManagedExtensionCommandProtocol.isOperation(immutable)
                && !ManagedMonitorProtocol.isOperation(immutable)) {
            ProviderRuntimeProtocol.control(immutable, harnessSessionId, runtimeSessionId);
        }
        return (ManagedMonitorProtocol.isOperation(immutable)
                ? observationCoordinator.requireOrAdoptReadySession(harnessSessionId, runtimeSessionId)
                : observationCoordinator.requireRequestSession(harnessSessionId, runtimeSessionId))
                .thenCompose(context -> {
                    if (ManagedMcpProtocol.isOperation(immutable)) {
                        ManagedMcpProtocol.validateSession(context.session(), immutable);
                    }
                    if (ManagedHookProtocol.isOperation(immutable)) {
                        ManagedHookProtocol.validateSession(context.session(), immutable);
                    }
                    if (ManagedExtensionCommandProtocol.isOperation(immutable)) {
                        ManagedExtensionCommandProtocol.validateSession(context.session(), immutable);
                    }
                    ToolExecutionRecord watch = ManagedMonitorProtocol.isOperation(immutable)
                            ? requireMonitorWatch(context, immutable) : null;
                    boolean recovery = ManagedMcpProtocol.isRecovery(immutable) || ManagedHookProtocol.isRecovery(immutable)
                            || ManagedExtensionCommandProtocol.isRecovery(immutable)
                            || ManagedMonitorProtocol.isRecovery(immutable);
                    if (recovery && bindingRepository.requireHarnessRecovery(context.binding().getRequest(),
                            context.session().getScope(), harnessSessionId, authority)) {
                        if ("mcp-release".equals(immutable.get("kind"))
                                && !bindingRepository.isHarnessDraining(context.session().getScope().getTenantId(), harnessSessionId)) {
                            throw conflict("runtime_lifecycle_operation_invalid", "MCP release requires resource drain");
                        }
                    }
                    if (!recovery) {
                        if (authority != null && !ManagedHookProtocol.isOperation(immutable)) {
                            throw conflict("runtime_lifecycle_operation_invalid", "Only Hook control may use lifecycle authority");
                        }
                        if (ManagedHookProtocol.isOperation(immutable)) {
                            bindingRepository.requireHookAdmission(context.binding().getRequest(),
                                    context.session().getScope(), harnessSessionId, authority);
                        } else {
                            bindingRepository.requireHarnessAdmission(context.binding().getRequest(),
                                    context.session().getScope(), harnessSessionId, authority);
                        }
                    }
                    // A Monitor control runs unfenced, like the scan's status
                    // ask: its watch's hold row, not the control fence, keeps
                    // the Runtime Session from releasing while the watch may
                    // run, so the watch's own turn finishing during an
                    // auto-stop answers held, never busy (#13896).
                    // Monitor の制御操作は走査時の状態照会と同じくフェンスなしで動く。監視が動いている可能性が
                    // ある間に Runtime セッションの解放を防ぐのは、制御用のフェンスではなく監視の保持行で
                    // ある。そのため自動停止中に監視を開始したターンが終了した場合、使用中ではなく保持中と応答
                    // する（#13896）。
                    boolean fenced = watch == null;
                    context.lock();
                    try {
                        bindingRegistry.requireReadySessionRecord(context);
                        if (ManagedExtensionCommandProtocol.isOperation(immutable)) {
                            if (extensionCommandVerifier == null) {
                                throw new RuntimeBrokerException(501, "managed_extension_command_unavailable",
                                        "Extension command permission verification is unavailable.", false);
                            }
                            extensionCommandVerifier.verify(context.binding(), context.session(), immutable);
                        }
                        if (fenced) {
                            context.beginControl();
                        }
                    } finally {
                        context.unlock();
                    }
                    CompletionStage<Object> result;
                    try {
                        bindingRegistry.requireUsableLease(context);
                        result = mapFailure(safeStage(() ->
                                transport.control(context.lease(),
                                        authority == null && context.session().getScope().getLifecycleAuthority() == null ? context.session()
                                                : new RuntimeSession(context.session().getHarnessSessionId(), context.session().getRuntimeSessionId(),
                                                        context.session().getTurnKind(), context.session().getScope().withLifecycleAuthority(authority)), immutable)),
                                "runtime_control_failed",
                                "Runtime control operation failed");
                    } catch (RuntimeException | Error failure) {
                        if (fenced) {
                            context.endControl();
                        }
                        throw failure;
                    }
                    if (watch != null) {
                        // The worker's exit evidence ends the watch's hold
                        // here, as the sweep's own answer would: a Harness
                        // auto-stop releases the row without a close (#13896).
                        // 走査自体による応答と同じく、ワーカーから得た終了の証拠で監視の保持をここで終了する。
                        // Harness の自動停止で、クローズを待たずに行を解放できる（#13896）。
                        result = result.thenApply(view -> {
                            if (view instanceof Map<?, ?> answer
                                    && "exited".equals(answer.get("state"))) {
                                executionState.settleBackgroundProcess(watch, (Map<String, Object>) view);
                            }
                            return view;
                        });
                    }
                    return result.whenComplete((ignored, error) -> {
                        if (fenced) {
                            context.endControl();
                        }
                    });
                });
    }

    /**
     * A client Monitor control names one of this Runtime Session's own
     * watches: {@code operationId} is the execution that started it and
     * {@code targetOperationId} the call the worker derived its unit from.
     * Another Session's watch, a row of another family or a mismatched pair
     * is refused with the protocol's own shape before the worker sees it.
     *
     * クライアントからの Monitor 制御は、この Runtime セッション自身の監視を一つ指定する。
     * operationId はその監視を開始した実行で、targetOperationId はワーカーが監視単位を導き出した元の
     * 呼び出しである。他のセッションの監視、種別が異なる行、対応が一致しない組を指定した要求は、
     * ワーカーに渡す前にプロトコルで定めた形式で拒否する。
     */
    private ToolExecutionRecord requireMonitorWatch(SessionContext context,
            Map<String, Object> operation) {
        ManagedMonitorProtocol.validateSession(context.session(), operation);
        String rowId = operation.get("operationId") + ":process";
        // Every hold row passed the ledger's id bounds on the way in, so an
        // id that cannot (a NUL, or too long once suffixed) names no watch:
        // it gets the protocol's refusal, not the ledger's (#13896).
        // すべての保持行の ID は登録時に台帳の境界条件を満たしている。その条件を満たせない ID（NUL
        // を含む場合や接尾辞を付けると長すぎる場合）はどの監視も指さないため、台帳ではなくプロトコルの
        // 拒否を返す（#13896）。
        ToolExecutionRecord watch;
        try {
            watch = executionRepository.findByExecutionCallId(
                    BrokerValues.requireId(rowId, "operationId"));
        } catch (IllegalArgumentException unnamed) {
            watch = null;
        }
        if (watch == null || ManagedHoldFamily.of(watch) != ManagedHoldFamily.MONITOR
                || !operation.get("targetOperationId").equals(watch.getReference().get("callId"))
                || !watch.getHarnessSessionId().equals(context.session().getHarnessSessionId())
                || !watch.getRuntimeSessionId().equals(context.session().getRuntimeSessionId())
                || !watch.getBindingId().equals(context.binding().getBindingId())
                || watch.getRuntimeGeneration() != context.binding().getGeneration()) {
            throw invalid("runtime_control_operation_invalid",
                    "Monitor operation does not belong to the acquired Session.");
        }
        return watch;
    }

    public CompletionStage<ToolExecutionRecord> createExecution(
            String harnessSessionId, String runtimeSessionId,
            String idempotencyKey, Map<String, Object> reference) {
        requireOpen(closed);
        String key = BrokerValues.requireId(idempotencyKey,
                "idempotencyKey");
        if (reference == null || reference.containsKey("dispatchMode")
                || reference.containsKey("payloadDigest")
                || reference.containsKey("publicationId")
                || reference.containsKey("runtimeProtocol")
                || reference.containsKey("inputDigest")
                || reference.containsKey("executionCallId")) {
            throw invalid("runtime_reference_invalid", "Execution reference contains reserved fields");
        }
        Map<String, Object> immutable;
        try {
            immutable = immutableMap(reference, "reference");
        } catch (RuntimeBrokerException invalidReference) {
            return CompletableFuture.failedFuture(invalidReference);
        }
        if (immutable.containsKey("invocationId") || immutable.containsKey("capabilityDigest")
                || immutable.containsKey("policyRevision")) {
            return CompletableFuture.failedFuture(invalid("runtime_reference_invalid",
                    "Prepared provider invocations require reserve and start"));
        }
        return createExecutionReceipt(harnessSessionId, runtimeSessionId, key, immutable, true);
    }

    public CompletionStage<ToolExecutionRecord> prepareExecution(
            String harnessSessionId, String runtimeSessionId,
            String idempotencyKey, Map<String, Object> reference) {
        return prepareExecution(harnessSessionId, runtimeSessionId,
                idempotencyKey, reference, null);
    }

    @Override
    public CompletionStage<TerminalHoldAdmission> admitTerminalHold(
            String harnessSessionId, String terminalId) {
        return terminalHolds.admit(harnessSessionId, terminalId);
    }

    @Override
    public CompletionStage<ToolExecutionRecord> abandonTerminalHold(
            String harnessSessionId, String terminalId, String executionCallId) {
        return terminalHolds.abandon(harnessSessionId, terminalId, executionCallId);
    }

    @Override
    public CompletionStage<Void> markTerminalPtyEstablished(
            String harnessSessionId, String terminalId) {
        return terminalHolds.markPtyEstablished(harnessSessionId, terminalId);
    }

    /** A v3 reservation keeps the raw payload digest distinct from canonical input.
     * v3 の予約では、正規化した入力と生のペイロードのダイジェストを区別する。
     */
    public CompletionStage<ToolExecutionRecord> prepareExecution(
            String harnessSessionId, String runtimeSessionId,
            String idempotencyKey, Map<String, Object> reference,
            String payloadDigest) {
        return prepareExecution(harnessSessionId, runtimeSessionId,
                idempotencyKey, reference, payloadDigest, null);
    }

    public CompletionStage<ToolExecutionRecord> prepareExecution(
            String harnessSessionId, String runtimeSessionId,
            String idempotencyKey, Map<String, Object> reference,
            String payloadDigest, String publicationId) {
        requireOpen(closed);
        String key = BrokerValues.requireId(idempotencyKey, "idempotencyKey");
        return prepareExecutionReference(runtimeSessionId, reference, payloadDigest, publicationId)
                .thenCompose(immutable -> createExecutionReceipt(harnessSessionId, runtimeSessionId, key, immutable, false));
    }

    public CompletionStage<ToolExecutionRecord> startExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId, String payloadJson) {
        return startExecution(harnessSessionId, runtimeSessionId,
                executionCallId, payloadJson, null, null);
    }

    public CompletionStage<ToolExecutionRecord> startExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId, String payloadJson,
            String publicationId, String publicationToken) {
        requireOpen(closed);
        String executionId = BrokerValues.requireId(executionCallId, "executionCallId");
        CompletionStage<ToolExecutionRecord> started = observationCoordinator.requireRequestSession(harnessSessionId, runtimeSessionId)
                .thenCompose(context -> {
                    context.lock();
                    try {
                        bindingRegistry.requireReadySessionRecord(context);
                        ToolExecutionRecord record = executionState.requireExecution(context, executionId);
                        if (RuntimeToolMeasurements.selected(record.getReference())) {
                            RuntimeToolMeasurements.requireProfile(context.session());
                        }
                        boolean v3 = isPublicationV3(record.getReference());
                        if (!"deferred".equals(record.getReference().get("dispatchMode")) && !v3) {
                            throw conflict("runtime_execution_conflict", "Execution was not reserved for deferred dispatch");
                        }
                        if (v3 && (publicationVerifier == null || publicationId == null
                                || publicationToken == null)) {
                            throw unavailable("runtime_execution_publication_required",
                                    "Tool v3 requires an installed publication before dispatch", null);
                        }
                        if (v3 && !publicationId.equals(record.getReference().get("publicationId"))) {
                            throw conflict("runtime_execution_conflict", "Original publication ID changed");
                        }
                        if (!v3 && (publicationId != null || publicationToken != null)) {
                            throw invalid("runtime_reference_invalid", "Tool v2 has no publication grant");
                        }
                        RuntimeDispatchPayloadAdmission.Admitted admitted =
                                payloadAdmission.admit(context, record, v3, payloadJson);
                        Map<String, Object> payload = admitted.payload();
                        String toolName = (String) payload.get("toolName");
                        var verifiedPayload = admitted.verified();
                        if (v3) {
                            if (!"run_shell_command".equals(payload.get("toolName"))
                                    && !"monitor".equals(payload.get("toolName"))) {
                                throw invalid("runtime_payload_invalid", "Tool v3 requires Shell or Monitor");
                            }
                            RuntimePublicationGrant grant = publicationVerifier.verify(record,
                                    publicationId, publicationToken);
                            if (!shouldDriveDispatch(record)) {
                                return CompletableFuture.completedFuture(record);
                            }
                            bindingRegistry.requireUsableLease(context);
                            var externalShell = WorkspaceExecutionProfile.isExternalShellRequest(
                                    context.binding().getRequest())
                                            ? publicationVerifier.externalShell() : null;
                            // The external worker holds no control-plane credential:
                            // the Broker opens its own capture channel and becomes
                            // the producer, so no grant is installed there.
                            // 外部ワーカーはコントロールプレーンの資格情報を持たない。Broker
                            // が自分のキャプチャチャネルを開いて生成側になるため、外部ワーカーには許可を設定
                            // しない。
                            CompletionStage<?> installed = externalShell == null
                                    ? safeStage(() -> transport.installPublication(
                                            context.lease(), context.session(), grant))
                                    : safeStage(() -> externalShell.begin(context.lease(),
                                            context.binding(), record, grant));
                            return mapFailure(installed,
                                    "runtime_publication_install_failed", "Publication installation failed")
                                    .thenApply(channel -> {
                                        context.lock();
                                        try {
                                            ToolExecutionRecord current = executionRepository
                                                    .findByExecutionCallId(executionId);
                                            if (current == null || current.isTerminal()
                                                    || current.isCancelRequested()
                                                    || current.getState() == ToolExecutionRecord.State.UNKNOWN) {
                                                return current == null ? record : current;
                                            }
                                            // The detached family holds its Runtime
                                            // through its own ledger row: a monitor
                                            // turn for `monitor`, the Shell process
                                            // for `is_background`. The family keys on
                                            // the validated toolName, never on the
                                            // optional caller marker (#13930 R1-23):
                                            // a marker-less monitor payload must
                                            // still admit its hold row.
                                            // 切り離して動く処理は自分の台帳行で Runtime を保持する。monitor なら Monitor
                                            // のターン、is_background なら Shell のプロセスがその行に当たる。
                                            // 種別は検証済みの toolName で決め、呼び出し元の任意指定マーカーには依存しない
                                            // （#13930 R1-23）。マーカーのない monitor のペイロードでも保持行を受け付ける
                                            // 必要がある。
                                            Map<?, ?> toolInput = (Map<?, ?>) payload.get("input");
                                            ManagedHoldFamily family = "monitor".equals(toolName)
                                                    ? ManagedHoldFamily.MONITOR
                                                    : Boolean.TRUE.equals(toolInput.get("is_background"))
                                                            ? ManagedHoldFamily.SHELL
                                                            : null;
                                            if (family != null) {
                                                admitBackgroundProcess(context, current, family);
                                            }
                                            executionDispatcher.beginDispatch(context, current, payload,
                                                    grant, verifiedPayload,
                                                    channel instanceof String id ? id : null);
                                            ToolExecutionRecord latest = executionRepository
                                                    .findByExecutionCallId(executionId);
                                            return latest == null ? current : latest;
                                        } finally {
                                            context.unlock();
                                        }
                                    });
                        }
                        if (shouldDriveDispatch(record)) {
                            executionDispatcher.beginDispatch(context, record, payload,
                                    null, verifiedPayload);
                        }
                        ToolExecutionRecord latest = executionRepository.findByExecutionCallId(executionId);
                        return CompletableFuture.completedFuture(latest == null ? record : latest);
                    } finally {
                        context.unlock();
                    }
                });
        return mapStoreFailure(executionState.unknownWhenAdmissionClosed(started,
                harnessSessionId, runtimeSessionId, executionId)
                .thenCompose(record -> executionReconciler.measuredResult(record, 0)));
    }

    public CompletionStage<ToolExecutionRecord> startExecution(
            String harnessSessionId, String runtimeSessionId, String executionCallId) {
        requireOpen(closed);
        String executionId = BrokerValues.requireId(executionCallId, "executionCallId");
        CompletionStage<ToolExecutionRecord> started = bindingRegistry.requireReadySession(
                harnessSessionId, runtimeSessionId)
                .thenApply(context -> {
                    context.lock();
                    try {
                        bindingRegistry.requireReadySessionRecord(context);
                        ToolExecutionRecord record = executionState.requireExecution(context, executionId);
                        if (!ProviderRuntimeProtocol.isReference(record.getReference())) {
                            throw invalid("runtime_payload_invalid", "Deferred execution requires payloadJson");
                        }
                        ProviderRuntimeProtocol.reference(record.getReference(), runtimeSessionId);
                        if (shouldDriveDispatch(record)) {
                            executionDispatcher.beginDispatch(context, record);
                        }
                        return executionState.requireExecution(context, executionId);
                    } finally {
                        context.unlock();
                    }
                });
        return mapStoreFailure(executionState.unknownWhenAdmissionClosed(started,
                harnessSessionId, runtimeSessionId, executionId));
    }

    private CompletionStage<ToolExecutionRecord> createExecutionReceipt(
            String harnessSessionId, String runtimeSessionId, String key,
            Map<String, Object> reference, boolean dispatch) {
        // Clients replay an idempotent prepare once on retryable failure; an
        // unmapped store outage must read as that class, not as a terminal
        // 500 carrying an unclassified retryable flag.
        // 再試行可能な失敗ならクライアントは冪等な準備操作を 1 回再送する。対応付けがまだないストア障害
        // もこの種別として扱い、分類されていない再試行可フラグ付きの終端 500 にはしない。
        return mapStoreFailure(safeStage(() -> {
            ToolExecutionRecord receipt = executionRepository.findByIdempotencyKey(key);
            if (receipt != null && receipt.isTerminal()) {
                executionState.requireOwnedExecution(harnessSessionId, runtimeSessionId,
                        receipt.getExecutionCallId());
                if (!BrokerValues.sameJsonMap(receipt.getReference(),
                        immutableMap(reference, "reference"))) {
                    throw conflict("runtime_idempotency_conflict",
                            "idempotency key belongs to another request");
                }
                return executionReconciler.measuredResult(receipt, 0);
            }
            return observationCoordinator.requireRequestSession(harnessSessionId, runtimeSessionId)
                    .thenApply(context -> createExecution(context, key, reference, dispatch));
        }));
    }

    public CompletionStage<ToolExecutionRecord> getExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        requireOpen(closed);
        String executionId = BrokerValues.requireId(executionCallId,
                "executionCallId");
        return mapStoreFailure(safeStage(() -> {
            ToolExecutionRecord saved = executionState.requireOwnedExecution(harnessSessionId,
                    runtimeSessionId, executionId);
            if (saved.isTerminal()) {
                return executionReconciler.measuredResult(saved, 0);
            }
            if (isPublicationV3(saved.getReference())) {
                if (saved.getState() == ToolExecutionRecord.State.UNKNOWN
                        && publicationVerifier != null) {
                    Map<String, Object> durable = publicationVerifier.finished(saved);
                    if (durable != null) {
                        return CompletableFuture.completedFuture(executionReconciler.absorbRuntimeStatus(saved,
                                RuntimeExecutionReconciler.requireRuntimeStatus(
                                        Map.of("state", "settled", "result", durable)), false).getRecord());
                    }
                }
            }
            return executionState.unknownWhenAdmissionClosed(
                    observationCoordinator.requireRequestSession(harnessSessionId, runtimeSessionId)
                            .thenCompose(context -> {
                                ToolExecutionRecord current = executionState.requireExecution(context, executionId);
                                // Adoption may have checked while the tool was still running.
                                // 引き継ぎ時の確認は、ツールがまだ実行中の時点だった可能性がある。
                                if ((current.getState() == ToolExecutionRecord.State.EXECUTING
                                        || current.getState() == ToolExecutionRecord.State.CANCEL_REQUESTED)
                                        && current.getDispatchOwner() != null
                                        && !brokerOwnerId.equals(current.getDispatchOwner())) {
                                    return executionReconciler.reconcileInContext(context, current, true, true)
                                            .thenApply(ExecutionReconciliation::getRecord)
                                            .toCompletableFuture()
                                            // Bound this poll without abandoning the shared Worker lookup.
                                            // 共有の Worker 照会は放棄せず、このポーリングの待ち時間だけを制限する。
                                            .completeOnTimeout(current, 2, TimeUnit.SECONDS);
                                }
                                return CompletableFuture.completedFuture(current);
                            }),
                    harnessSessionId, runtimeSessionId, executionId);
        }));
    }

    /**
     * The runtime Session ids of this Harness Session still owed the close's
     * drain — restore the obligation after a restart, never discharge it
     * (#13930 R1-2). The durable pagination and the RELEASED-only discharge
     * invariant live in {@link RuntimeHoldInventory}; this method keeps the
     * admission, tenant resolution and error-mapping boundary.
     *
     * この Harness セッションのクローズ時に、まだドレインが必要な Runtime セッション ID。
     * 再起動後はその義務を復元し、解消済みにはしない（#13930 R1-2）。永続化した状態を使うページ送り
     * と RELEASED の場合だけ義務を解消する規則は RuntimeHoldInventory が担う。このメソッドは受付、
     * テナントの解決、エラーの変換を担う。
     */
    public CompletionStage<List<String>> listActiveHoldRuntimeSessionIds(
            String harnessSessionId) {
        requireOpen(closed);
        String id = BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId");
        return mapFailure(safeStage(() -> sessionResolver.resolveTenant(id)),
                "runtime_hold_inventory_scope_failed",
                "Runtime hold inventory scope resolution failed")
                .thenApply(tenant -> holdInventory.activeRuntimeSessionIds(id, tenant));
    }

    public CompletionStage<Map<String, Object>> installPublisher(String harnessSessionId,
            String runtimeSessionId, Map<String, Object> publisher, Long writerGeneration) {
        return mapStoreFailure(safeStage(() -> observationCoordinator.installPublisher(
                harnessSessionId, runtimeSessionId, publisher, writerGeneration)));
    }

    @Override
    public CompletionStage<Void> detachPublisher(String harnessSessionId,
            String runtimeSessionId, Long writerGeneration, Map<String, Long> appliedThrough) {
        return mapStoreFailure(safeStage(() -> observationCoordinator.detachPublisher(
                harnessSessionId, runtimeSessionId, writerGeneration, appliedThrough)));
    }

    @Override
    public CompletionStage<List<Map<String, Object>>> listStagedDeliveries(
            String harnessSessionId, String writerId, long writerGeneration) {
        return mapStoreFailure(safeStage(() -> observationCoordinator.listStagedDeliveries(
                harnessSessionId, writerId, writerGeneration)));
    }

    @Override
    public CompletionStage<Void> acknowledgeStagedDeliveries(String harnessSessionId,
            String writerId, long writerGeneration, String executionCallId, long throughSeq) {
        return mapStoreFailure(safeStage(() -> observationCoordinator.acknowledgeStagedDeliveries(
                harnessSessionId, writerId, writerGeneration, executionCallId, throughSeq)));
    }

    private CompletionStage<Map<String, Object>> acknowledgeLocalExecution(String harnessSessionId,
            String runtimeSessionId, String executionCallId, Map<String, Object> receipt) {
        requireOpen(closed);
        Map<String, Object> savedReceipt = immutableMap(receipt, "receipt");
        return bindingRegistry.requireReadySession(harnessSessionId, runtimeSessionId).thenCompose(context -> {
            ToolExecutionRecord record;
            context.lock();
            try {
                bindingRegistry.requireReadySessionRecord(context);
                record = executionState.requireExecution(context, executionCallId);
                if (!record.isSettled()
                        || !isProtocolV3(record.getReference())
                        || !record.getExecutionCallId().equals(savedReceipt.get("executionCallId"))) {
                    throw conflict("runtime_execution_conflict", "Only the original settled Tool v3 result can be acknowledged");
                }
                Map<String, Object> noStart = sshNoStartReceipt(context.binding(), record);
                if (noStart != null && !sameReceipt(noStart, savedReceipt)) {
                    throw conflict("runtime_execution_conflict", "Session receipt conflicts with the durable no-start result");
                }
                context.beginControl();
            } finally {
                context.unlock();
            }
            return safeStage(() -> {
                bindingRegistry.requireUsableLease(context);
                return RuntimeToolMeasurements.selected(record.getReference())
                        ? executionReconciler.acknowledgeMeasured(context, record, savedReceipt)
                        : transport.acknowledge(context.lease(), context.session(), record.getReference(), savedReceipt);
            }).thenApply(status -> {
                if (!"settled".equals(status.get("state"))) {
                    throw conflict("runtime_execution_conflict", "Runtime did not confirm the result acknowledgement");
                }
                return status;
            }).whenComplete((ignored, error) -> context.endControl());
        });
    }

    public CompletionStage<Map<String, Object>> acknowledgeExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId, Map<String, Object> receipt) {
        requireOpen(closed);
        String id = BrokerValues.requireId(executionCallId, "executionCallId");
        return mapStoreFailure(safeStage(() -> bindingRegistry.requireReadySession(harnessSessionId, runtimeSessionId)
                .thenCompose(context -> {
                    ToolExecutionRecord execution = executionState.requireExecution(context, id);
                    if (!isPublicationV3(execution.getReference())) {
                        return acknowledgeLocalExecution(harnessSessionId, runtimeSessionId, id, receipt);
                    }
                    context.lock();
                    try {
                        bindingRegistry.requireReadySessionRecord(context);
                        execution = executionState.requireExecution(context, id);
                        if (!execution.isSettled()
                                || !execution.getBindingId().equals(context.binding().getBindingId())
                                || execution.getRuntimeGeneration() != context.binding().getGeneration()
                                || publicationVerifier == null && sshNoStartReceipt(context.binding(), execution) == null) {
                            throw conflict("runtime_execution_conflict", "Original Tool v3 execution is unavailable");
                        }
                        context.beginControl();
                    } finally {
                        context.unlock();
                    }
                    ToolExecutionRecord original = execution;
                    if (isDetachedCapture(original.getResult())) {
                        return mapFailure(safeStage(() -> {
                            // The detached family has no publication durable
                            // of its own: the settled handle envelope is
                            // canonical, and a matching blocked receipt
                            // acknowledges exactly it. The refuse-rides the
                            // stage so the control always ends with it.
                            // 切り離して動く種別には公開結果を独立に永続化したものがない。確定済みハンドルの
                            // エンベロープを正本とし、それに一致するブロック済みの受領記録がまさにその内容を確認
                            // する。拒否は非同期処理のステージで伝え、制御操作も必ずそれとともに終了する。
                            if (receipt == null
                                    || !receipt.keySet().equals(Set.of("executionCallId",
                                            "manifest", "deliveryStatus", "historyRevision"))
                                    || !id.equals(receipt.get("executionCallId"))
                                    || receipt.get("manifest") != null
                                    || !"blocked".equals(receipt.get("deliveryStatus"))
                                    || receipt.get("historyRevision") != null) {
                                throw conflict("runtime_execution_conflict",
                                        "Session receipt conflicts with publication");
                            }
                            bindingRegistry.requireUsableLease(context);
                            return RuntimeToolMeasurements.selected(original.getReference())
                                    ? executionReconciler.acknowledgeMeasured(context, original, receipt)
                                    : transport.acknowledgeV3(context.lease(),
                                    context.session(), original.getReference(),
                                    receipt);
                        }), "runtime_execution_ack_failed", "Tool v3 acknowledgement failed")
                            .whenComplete((ignored, error) -> context.endControl());
                    }
                    return mapFailure(safeStage(() -> {
                        Map<String, Object> saved = sshNoStartReceipt(context.binding(), original);
                        if (saved == null) {
                            saved = publicationVerifier.receipt(original);
                        }
                        if (saved == null || !sameReceipt(saved, receipt)) {
                            throw conflict("runtime_execution_conflict", "Session receipt conflicts with publication");
                        }
                        bindingRegistry.requireUsableLease(context);
                        if (WorkspaceExecutionProfile.isExternalShellRequest(
                                context.binding().getRequest())) {
                            // The worker holds no control-plane credential and
                            // never saw this publication: its settled envelope
                            // names its own local manifest, so asking it to
                            // acknowledge the control plane's could only ever
                            // conflict. The saved receipt above is the whole
                            // proof on this lane, and the worker's own sequences
                            // were acknowledged before the execution settled.
                            // ワーカーはコントロールプレーンの資格情報を持たず、この公開内容を見ていない。
                            // ワーカーで確定したエンベロープが指すのは自身のローカルマニフェストなので、
                            // コントロールプレーンのものの確認を求めても必ず競合する。この経路の証拠は上の保存済み
                            // 受領記録ですべてであり、ワーカー自身のシーケンスは実行が決着する前に確認済みである。
                            return CompletableFuture.completedFuture(
                                    Map.<String, Object>of("state", "settled"));
                        }
                        return RuntimeToolMeasurements.selected(original.getReference())
                                ? executionReconciler.acknowledgeMeasured(context, original, saved)
                                : transport.acknowledgeV3(context.lease(), context.session(),
                                original.getReference(), saved);
                    }), "runtime_execution_ack_failed", "Tool v3 acknowledgement failed")
                            .whenComplete((ignored, error) -> context.endControl());
                })));
    }

    public CompletionStage<ToolExecutionRecord> cancelExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        return executionCancellation.cancelExecution(harnessSessionId, runtimeSessionId, executionCallId,
                observationCoordinator::requireRequestSession);
    }

    /**
     * Asks the original Runtime once whether an {@code UNKNOWN} execution
     * settled, and settles the record only on that evidence. Any other
     * answer, and any failure, leaves it {@code UNKNOWN}. This never executes
     * or re-claims the dispatch, and it never retries: polling belongs to
     * the caller. A record that is not {@code UNKNOWN} is answered from the
     * repository before any Session or liveness check.
     *
     * UNKNOWN の実行が決着したかを元の Runtime に一度だけ問い合わせ、その証拠があるときに限り記録を
     * 確定する。それ以外の応答や失敗なら UNKNOWN のままとする。ディスパッチの実行も操作権の再取得も
     * 行わず、ここでは再試行しない。ポーリングは呼び出し側が担う。すでに UNKNOWN 以外の記録なら、
     * セッションや生存状態を検査する前にリポジトリから応答する。
     */
    public CompletionStage<ExecutionReconciliation> reconcileExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        return executionReconciler.reconcileExecution(harnessSessionId, runtimeSessionId, executionCallId);
    }

    /**
     * The HTTP face's automatic observation of an UNKNOWN execution: the
     * same evidence-only lookup as {@link #reconcileExecution}, except that
     * a lookup that just ran cools the execution for a short window, so
     * rapid polling shares the one answer instead of fanning every request
     * through to the worker (issue #13183 saw hundreds of status calls per
     * execution this way).
     *
     * HTTP 経由で UNKNOWN の実行を自動観測する。reconcileExecution と同様、証拠だけに基づく照会
     * だが、直近で照会した実行は短時間再照会を抑制する。短い間隔でポーリングしてもワーカーへ要求を
     * すべて転送せず一つの答えを共有する。issue #13183 では転送によって 1 実行当たり数百回の状態
     * 呼び出しが発生していた。
     */
    public CompletionStage<ExecutionReconciliation> observeExecution(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        return executionReconciler.observeExecution(harnessSessionId, runtimeSessionId, executionCallId);
    }

    public CompletionStage<Boolean> releaseOriginal(String harnessSessionId, String runtimeSessionId,
            String bindingId, long generation) {
        return releaseOriginal(harnessSessionId, runtimeSessionId, bindingId, generation, null);
    }

    public CompletionStage<Boolean> releaseOriginal(String harnessSessionId, String runtimeSessionId,
            String bindingId, long generation, RuntimeLifecycleAuthority authority) {
        return releaseOriginal(harnessSessionId, runtimeSessionId, bindingId, generation, authority, false);
    }

    public CompletionStage<Boolean> releaseOriginal(String harnessSessionId, String runtimeSessionId,
            String bindingId, long generation, RuntimeLifecycleAuthority authority, boolean drain) {
        requireOpen(closed);
        RuntimeBindingRecord binding = bindingRepository.findById(bindingId);
        boolean shared = binding != null && HarnessOwnership.sharesRuntimeSessions(binding.getRequest());
        if (binding == null || binding.getGeneration() != generation
                || !shared && (!harnessSessionId.equals(binding.getRequest().getIsolationKey())
                        || !"session".equals(binding.getRequest().getScope().getIsolationClass()))) {
            return failed(conflict("runtime_session_conflict", "Cleanup owner differs from original binding"));
        }
        RuntimeSessionRecord stored = sessionRepository.findById(binding.getRequest().getScope(), runtimeSessionId);
        if (stored == null && shared) {
            // Nothing on a shared binding proves this Harness owns an unused Runtime Session id.
            // 共有バインディング上には、未使用の Runtime セッション ID をこの Harness が所有することを証明
            // するものはない。
            return failed(conflict("runtime_session_conflict", "Cleanup owner has no original Session"));
        }
        if (stored == null) {
            // Admission and this tombstone serialize under the binding lock. A late
            // acquire must observe RELEASED instead of creating a new owner.
            // 受付とこの削除記録の作成は、バインディングのロックで直列化する。遅れて来た取得処理は、
            // 新しい所有者を作らず RELEASED を検出しなければならない。
            stored = bindingRepository.createSessionTombstone(sessionRepository, new RuntimeSessionRecord(
                    new RuntimeSession(harnessSessionId, runtimeSessionId, "bootstrap", binding.getRequest().getScope().withLifecycleAuthority(authority)),
                    bindingId, generation, RuntimeSessionRecord.State.RELEASED, 0, clock.instant()));
        }
        if (!bindingId.equals(stored.getBindingId()) || stored.getRuntimeGeneration() != generation
                || !binding.getRequest().getScope().equals(stored.getSession().getScope())
                || !harnessSessionId.equals(stored.getSession().getHarnessSessionId())) {
            return failed(conflict("runtime_session_conflict", "Cleanup owner differs from original Session"));
        }
        return stored.getState() == RuntimeSessionRecord.State.RELEASED
                ? CompletableFuture.completedFuture(true) : release(harnessSessionId, runtimeSessionId, drain, authority);
    }

    /**
     * A routine release holds nothing back and stops nothing: a Session
     * with a provably live hold row is refused {@code runtime_session_held}
     * and its run keeps its Runtime. The drain arm — the Session close and
     * the control plane's close cascade — stops what is live first.
     *
     * 通常の解放では保留も停止も行わない。稼働中と確認できる保持行があるセッションには
     * runtime_session_held を返し、その実行は自身の Runtime を維持する。ドレインを行う経路
     * （セッションのクローズとコントロールプレーンの連鎖的なクローズ）は、まず稼働中の処理を停止
     * する。
     */
    public CompletionStage<Boolean> release(String harnessSessionId,
            String runtimeSessionId) {
        return release(harnessSessionId, runtimeSessionId, false);
    }

    public CompletionStage<Boolean> release(String harnessSessionId,
            String runtimeSessionId, boolean drain) {
        return release(harnessSessionId, runtimeSessionId, drain, null);
    }

    public CompletionStage<Boolean> release(String harnessSessionId,
            String runtimeSessionId, boolean drain, RuntimeLifecycleAuthority authority) {
        requireOpen(closed);
        String harnessId = BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId");
        String runtimeId = BrokerValues.requireRuntimeSessionId(runtimeSessionId, "runtimeSessionId");
        CompletableFuture<SessionContext> local = bindingRegistry.session(runtimeId);
        if (local == null) {
            return releasedSession(harnessId, runtimeId, drain, authority);
        }
        return local.thenCompose(context -> {
            if (!context.session().getHarnessSessionId().equals(harnessId)) {
                throw conflict("runtime_session_conflict",
                        "Runtime Session belongs to another Harness Session");
            }
            requireLifecycleRelease(context.binding().getRequest(), context.session(), authority);
            return sessionRelease.releaseSession(context, drain);
        });
    }

    private void requireLifecycleRelease(RuntimeProvisionRequest bindingRequest, RuntimeSession session,
            RuntimeLifecycleAuthority authority) {
        if (bindingRepository.requireHarnessRecovery(bindingRequest, session.getScope(), session.getHarnessSessionId(), authority)
                && !bindingRepository.isHarnessDraining(session.getScope().getTenantId(), session.getHarnessSessionId())) {
            throw conflict("runtime_admission_closed", "Lifecycle release requires resource drain");
        }
    }

    /**
     * Frees only the Workspace execution mount the Session holds, for the
     * recovery-blocked turn that parks alive forever by contract: the
     * Session row keeps its READY identity for the recovery fleet, so the
     * full release path — and its RELEASED-forever verdict — never runs
     * here. Only the latest acquire's claim may hand the mount back, and a
     * lifecycle operation's window refuses it like the sibling release.
     * A Session with an active operation keeps its mount honestly, the
     * same freeze the fleet promises while anything is unproven. An
     * observe-only sweep first settles any background row whose exit it
     * can prove — stopping nothing, because this handback is
     * observe-and-hold (#13800), not a drain — and the busy check then
     * re-reads without the exclusion, so a background row still live or
     * unproven keeps the mount instead of being handed back over a
     * running writer. A settled execution whose capture
     * never proved its writer stopped keeps the mount for good: the
     * operator-recovery family fences exactly that Workspace, and the
     * distinct refusal tells the caller that waiting settles nothing. The
     * gate reads the state as registered at this instant; it does not
     * fence a concurrent out-of-contract admission landing one instant
     * later. Resident-only: a Session this Broker does not hold (a dead
     * Daemon's residue) belongs to the LOST family's own sweep.
     *
     * 復旧でブロックされ、契約上は稼働したまま無期限に待機するターンを対象に、Session が保持する
     * Workspace の実行用マウントだけを返却する。復旧を受け持つワーカー群が READY の Session
     * を識別できるよう、Session 行は保持する。RELEASED を恒久的に確定する完全な解放処理はここでは使
     * わない。返却できるのは直近の取得に対応する権利を持つ場合だけで、他の解放経路と同様、
     * ライフサイクル操作中は拒否する。進行中の操作がある Session はマウントを保ち、状態を証明でき
     * ない間はそのままにする。最初の走査では終了を確認できたバックグラウンド行だけを確定する。
     * ドレインと異なり観測して保持する返却方式（#13800）なので、処理を停止することはない。
     * 続いて対象を除外せず使用中か再確認し、実行中または終了未確認のバックグラウンド行があれば
     * マウントを保持する。実行自体が確定しても、キャプチャー時の書き込み側の停止を証明できなければ、
     * 該当 Workspace は運用者による復旧対象としてマウントを保持し続ける。この場合は専用の拒否理由
     * で、待つだけでは解決しないことを知らせる。ゲートの判定対象はその瞬間の登録状態であり、
     * 契約の外で同時に発生した将来の受け入れを直列化するものではない。この処理の対象はこの Broker
     * が保持している Session だけで、停止した Daemon の残存 Session は LOST 系の走査が扱う。
     */
    public CompletionStage<Boolean> releaseMount(String harnessSessionId,
            String runtimeSessionId, String mountClaimId,
            RuntimeLifecycleAuthority authority) {
        requireOpen(closed);
        String harnessId = BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId");
        String runtimeId = BrokerValues.requireRuntimeSessionId(runtimeSessionId, "runtimeSessionId");
        String claimId = BrokerValues.requireId(mountClaimId, "mountClaimId");
        CompletableFuture<SessionContext> local = bindingRegistry.session(runtimeId);
        if (local == null) {
            return failed(unavailable("runtime_reconciliation_required",
                    "Runtime Session is not active in this Broker process"));
        }
        return local.thenCompose(context -> {
            if (!context.session().getHarnessSessionId().equals(harnessId)) {
                throw conflict("runtime_session_conflict",
                        "Runtime Session belongs to another Harness Session");
            }
            requireLifecycleRelease(context.binding().getRequest(), context.session(), authority);
            // The check and the clear share the lock every acquire records
            // its claim under, so a re-drive that claimed this identity
            // after the block can never lose its mount to the old handback.
            // 検査とクリアには、各取得処理が操作権を記録するのと同じロックを使う。このため、ブロック後に再
            // 駆動が同じ識別情報を取得しても、古い返却要求によってそのマウントが失われることはない。
            context.lock();
            try {
                if (!claimId.equals(context.mountClaim())) {
                    throw conflict("runtime_session_conflict",
                            "Mount claim was superseded by a later acquire");
                }
            } finally {
                context.unlock();
            }
            // R17-2 / R18-1: observe the unproven background rows (stop nothing —
            // observe-and-hold, #13800), then hand back under the claim/busy/
            // unproven guard in releaseMountAfterSweep: a provable exit un-wedges
            // a routine detach, a live or unproven row keeps the mount. Mount
            // handback only — the owner id stays re-acquirable (R13-1).
            // R17-2 / R18-1。終了未確認のバックグラウンド行は観測だけを行い、停止しない（観測して保持、
            // #13800）。その後 releaseMountAfterSweep で操作権、使用状況、未確認状態を検査してから返却
            // する。終了を確認できれば通常のデタッチを進め、稼働中または未確認ならマウントを保持する。
            // 返却するのはマウントだけで、所有者 ID は再取得可能なままとする（R13-1）。
            return executionRecovery.settleUnprovenBackgroundRows(context, false)
                    .thenCompose(ignored -> executionRecovery.releaseMountAfterSweep(
                            context, claimId, runtimeId));
        });
    }

    private CompletionStage<Boolean> releasedSession(
            String harnessSessionId, String runtimeSessionId,
            boolean drain, RuntimeLifecycleAuthority authority) {
        return bindingRegistry.persistedSession(harnessSessionId, runtimeSessionId)
                .thenCompose(record -> {
                    RuntimeBindingRecord binding = bindingRepository.findById(record.getBindingId());
                    requireLifecycleRelease(binding == null ? null : binding.getRequest(), record.getSession(), authority);
                    if (record.getState() == RuntimeSessionRecord.State.RELEASED) {
                        return CompletableFuture.completedFuture(true);
                    }
                    if ((record.getState() == RuntimeSessionRecord.State.ACQUIRING
                            || record.getState() == RuntimeSessionRecord.State.RELEASING)
                            && binding != null && binding.getGeneration() == record.getRuntimeGeneration()
                            && bindingRegistry.matchingLiveBinding(binding) != null) {
                        CompletableFuture<SessionContext> adopted = CompletableFuture.completedFuture(
                                new SessionContext(record.getSession(), binding, bindingRegistry.requireLiveBinding(binding).lease()));
                        boolean inserted = bindingRegistry.registerSession(runtimeSessionId, adopted) == null;
                        return release(harnessSessionId, runtimeSessionId, drain, authority).whenComplete((released, error) -> {
                            if (inserted && (error != null || !Boolean.TRUE.equals(released))) {
                                bindingRegistry.removeSession(runtimeSessionId, adopted);
                            }
                        });
                    }
                    if (record.isActive() && binding != null && binding.getRequest().isManagedContext()
                            && binding.getGeneration() == record.getRuntimeGeneration()
                            && (binding.getState() == RuntimeBindingRecord.State.READY
                                    || binding.getState() == RuntimeBindingRecord.State.DRAINING)
                            && bindingRepository.isHarnessDraining(record.getSession().getScope().getTenantId(),
                                    harnessSessionId)) {
                        return drainCoordinator.releaseSavedSession(binding, record, null).thenApply(ignored -> true);
                    }
                    if (RuntimeObservationCoordinator.isExternalFilesBinding(binding) && binding.getState() == RuntimeBindingRecord.State.READY
                            && (record.getState() == RuntimeSessionRecord.State.READY || record.getState() == RuntimeSessionRecord.State.RELEASING)) {
                        return observationCoordinator.adoptExternalFileRelease(record, binding)
                                .thenCompose(ignored -> release(harnessSessionId, runtimeSessionId, drain, authority));
                    }
                    // A Broker that died mid-acquire or mid-release leaves the
                    // Session ACQUIRING or RELEASING; both pin a LOST
                    // generation, and neither can ever be confirmed by a
                    // Runtime that is proven gone.
                    // Broker が取得または解放の途中で終了すると、セッションが ACQUIRING または RELEASING
                    // のまま残る。どちらも LOST の世代を固定し、すでに消滅が確定した Runtime から確認を得る
                    // ことはできない。
                    if (record.isActive() && binding != null
                            && binding.getState()
                                    == RuntimeBindingRecord.State.LOST
                            && binding.getGeneration()
                                    == record.getRuntimeGeneration()
                            && binding.hasStoppedWriters()
                            && !binding.getRequest().isManagedContext()
                            && !executionRepository.hasActiveByRuntimeSession(
                                    record.getBindingId(), record.getRuntimeGeneration(), runtimeSessionId)) {
                        RuntimeSessionRecord releasing = record;
                        if (releasing.getState() != RuntimeSessionRecord.State.RELEASING) {
                            releasing = sessionRepository.compareAndSet(
                                    releasing, releasing.withState(
                                            RuntimeSessionRecord.State
                                                    .RELEASING,
                                            clock.instant()));
                        }
                        if (releasing != null) {
                            sessionRelease.finishSessionRelease(releasing);
                            return CompletableFuture.completedFuture(true);
                        }
                    }
                    throw unavailable("runtime_reconciliation_required",
                            "Runtime Session is not active in this Broker "
                                    + "process");
                });
    }

    private ToolExecutionRecord createExecution(SessionContext context,
            String idempotencyKey, Map<String, Object> reference, boolean dispatch) {
        ToolExecutionRecord record;
        context.lock();
        try {
            bindingRegistry.requireReadySessionRecord(context);
            Map<String, Object> safeReference = immutableMap(reference,
                    "reference");
            String referenceSessionId = referenceString(safeReference,
                    "sessionId");
            if (!context.session().getRuntimeSessionId().equals(
                    referenceSessionId)) {
                throw invalid("runtime_reference_invalid",
                        "reference sessionId does not match the Runtime "
                                + "Session");
            }
            ToolExecutionRecord candidate = ToolExecutionRecord.prepared(
                    nextExecutionId(), idempotencyKey,
                    context.binding().getBindingId(),
                    context.binding().getGeneration(),
                    context.session().getHarnessSessionId(),
                    context.session().getRuntimeSessionId(),
                    referenceString(safeReference, "promptId"),
                    referenceString(safeReference, "callId"),
                    referenceString(safeReference,
                            isPublicationV3(safeReference)
                                    ? "payloadDigest" : "argsDigest"),
                    safeReference);
            // The JSON writer and the JDBC codec write an unpaired surrogate
            // as '?', so the Worker would run another tool name or input.
            // JSON ライターと JDBC コーデックは対にならないサロゲートを「?」として書き出すため、Worker
            // が異なるツール名または入力で実行してしまう。
            if (!BrokerValues.isWellFormedJson(safeReference)) {
                throw invalid("runtime_reference_invalid",
                        "reference must be well-formed text");
            }
            try {
                record = bindingRepository.admitExecution(sessionRepository,
                        executionRepository, candidate);
            } catch (IllegalArgumentException exception) {
                throw conflict("runtime_execution_conflict",
                        "execution identity is already in use", exception);
            }
            if (!record.sameRequest(candidate)) {
                throw conflict("runtime_idempotency_conflict",
                        "idempotency key belongs to another request");
            }
        } finally {
            context.unlock();
        }
        if (dispatch && shouldDriveDispatch(record)) {
            executionDispatcher.beginDispatch(context, record);
        }
        ToolExecutionRecord current = executionRepository
                .findByExecutionCallId(record.getExecutionCallId());
        return current == null ? record : current;
    }

    // H3: the background process (or Monitor watch) is its own ledger row,
    // admitted at start, carrying no model result and staying non-terminal
    // until physical proof — that is what `hasActiveBy*` counts while it
    // lives.
    // H3。バックグラウンドプロセス（または Monitor の監視）は、開始時に独立した台帳行として
    // 受け付ける。モデルの結果を持たず、実体の終了を確認できるまでは終端状態にならない。
    // 存続中はこの行を hasActiveBy* が数える。
    void admitBackgroundProcess(SessionContext context,
            ToolExecutionRecord invocation, ManagedHoldFamily family) {
        backgroundProcessAdmission.admit(context, invocation, family);
    }

    /**
     * Asks the physical owner of a background process for status. An
     * exited answer settles the process row with that evidence; anything
     * else keeps the row active and its hold, exactly the wedge semantics
     * — a status that cannot be proven never becomes a claimed end.
     *
     * バックグラウンドプロセスの実体を所有する側に状態を問い合わせる。終了済みの応答ならその証拠で
     * プロセス行を確定する。他の応答では行とその保持を有効なままにする。処理が進めないときの仕様
     * どおり、確認できない状態を終了済みと宣言しない。
     */
    public CompletionStage<ToolExecutionRecord> observeBackgroundProcess(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        return executionRecovery.observeBackgroundProcess(harnessSessionId, runtimeSessionId, executionCallId);
    }

    /**
     * H4f: the public task cancel's stop of one background Shell or
     * Monitor watch, named by the call that started it inside the Harness
     * Session that owns the task. It runs the drain sweep's status → stop
     * → status for that one hold row, so only the worker's exit evidence
     * settles the row, and the worker answers a stop only after the
     * stop-marked finalize that settles the task's record has returned.
     * It runs unfenced, like a client Monitor control: the hold row itself
     * keeps the Runtime Session from releasing while the process may run,
     * so a racing close's drain is never refused busy because of it.
     *
     * H4f。公開のタスクキャンセルからバックグラウンドの Shell または Monitor の監視を一つ停止する。
     * 対象はタスクを所有する Harness セッション内で、その処理を開始した呼び出しによって特定する。
     * ドレイン走査の「状態確認→停止→状態確認」をその保持行だけに適用する。行が確定するのはワーカー
     * が終了の証拠を返した場合だけで、ワーカーはタスク記録を確定する停止マーク付きの完了処理が戻る
     * まで停止応答を返さない。クライアントの Monitor 制御と同じくフェンスなしで動く。
     * プロセスがまだ動いている可能性がある間は保持行自体が Runtime セッションの解放を防ぐため、
     * 並行するクローズのドレインがこの制御を理由に使用中として拒否されることはない。
     */
    public CompletionStage<ToolExecutionRecord> stopBackgroundProcess(
            String tenantId, String harnessSessionId,
            String executionCallId) {
        return executionRecovery.stopBackgroundProcess(tenantId, harnessSessionId, executionCallId);
    }

    private CompletionStage<RuntimeSessionRecord> acquireSession(
            RuntimeSession session, String mountClaimId) {
        String runtimeSessionId = session.getRuntimeSessionId();
        CompletableFuture<SessionContext> created =
                new CompletableFuture<>();
        CompletableFuture<SessionContext> existing = bindingRegistry.registerSession(
                runtimeSessionId, created);
        CompletableFuture<SessionContext> selected = existing == null
                ? created : existing;
        if (existing == null) {
            safeStage(() -> acquireNewSession(session)).whenComplete(
                    (context, error) -> {
                        if (error == null) {
                            created.complete(context);
                        } else {
                            bindingRegistry.removeSession(runtimeSessionId, created);
                            created.completeExceptionally(unwrap(error));
                        }
                    });
        }
        return selected.thenCompose(context -> {
            RuntimeSessionRecord record;
            context.lock();
            try {
                bindingRepository.requireHarnessAdmission(context.binding().getRequest(), session.getScope(),
                        session.getHarnessSessionId(), session.getScope().getLifecycleAuthority());
                requireSameSession(context.session(), session);
                record = requireAcquireSessionRecord(context);
                context.mountClaim(mountClaimId);
            } finally {
                context.unlock();
            }
            return reclaimMount(context, record);
        });
    }

    private CompletionStage<SessionContext> acquireNewSession(
            RuntimeSession session) {
        RuntimeProvisionRequest request = provisionRequest(
                session.getScope(), session.getHarnessSessionId());
        return bindingProvisioning.ensureBinding(request).thenCompose(binding -> {
            RuntimeSessionRecord candidate = new RuntimeSessionRecord(
                    session, binding.record().getBindingId(),
                    binding.record().getGeneration(),
                    RuntimeSessionRecord.State.ACQUIRING, 0,
                    clock.instant());
            RuntimeSessionRecord stored;
            try {
                stored = bindingRepository.admitSession(sessionRepository, candidate);
            } catch (IllegalArgumentException exception) {
                throw conflict("runtime_session_conflict",
                        "runtimeSessionId belongs to another Session",
                        exception);
            }
            if (!stored.sameIdentity(candidate)) {
                throw conflict("runtime_session_conflict",
                        "runtimeSessionId belongs to another Session");
            }
            SessionContext context = new SessionContext(session,
                    binding.record(), binding.lease());
            if (stored.getState() == RuntimeSessionRecord.State.READY) {
                return executionRecovery.scanExecutions(context, stored, null);
            }
            if (stored.getState()
                    != RuntimeSessionRecord.State.ACQUIRING) {
                throw conflict("runtime_session_not_acquirable",
                        "Runtime Session is not acquirable");
            }
            RuntimeSessionRecord expected = stored;
            return mapFailure(safeStage(() -> transport.acquire(binding.lease(), session)),
                    "runtime_session_acquire_failed",
                    "Runtime Session acquisition failed")
                    .handle((ignored, error) -> {
                        if (error != null) {
                            throw new CompletionException(unwrap(error));
                        }
                        RuntimeSessionRecord ready =
                                sessionRepository.compareAndSet(expected,
                                        expected.withState(
                                                RuntimeSessionRecord.State
                                                        .READY,
                                                clock.instant()));
                        if (ready == null) {
                            RuntimeSessionRecord current = sessionRepository
                                    .findById(session.getScope(),
                                            session.getRuntimeSessionId());
                            if (current == null
                                    || !current.sameIdentity(candidate)
                                    || current.getState()
                                            != RuntimeSessionRecord.State
                                                    .READY) {
                                throw conflict(
                                        "runtime_session_state_conflict",
                                        "Runtime Session changed while it "
                                                + "was being acquired");
                            }
                        }
                        return context;
                    });
        });
    }

    /** Trusted maintenance of the saved generation; never resolves current authorization or provisions a replacement.
     * 保存済み世代に対する信頼済みの保守操作。現在の認可の解決も代替リソースのプロビジョニングも行
     * わない。
     */
    public CompletionStage<RuntimeBindingRecord> recoverBinding(String bindingId, long expectedGeneration) {
        return bindingProvisioning.recoverBinding(bindingId, expectedGeneration, false);
    }

    /** 已核原 endpoint 的宿主专用入口；快照版本过期或工具未决时不得进入恢复。 */
    public CompletionStage<RuntimeBindingRecord> recoverExternalWorkspaceBinding(
            String bindingId, long expectedGeneration, long expectedVersion) {
        return bindingProvisioning.recoverBinding(bindingId, expectedGeneration, false, expectedVersion);
    }

    private RuntimeSessionRecord requireAcquireSessionRecord(SessionContext context) {
        return bindingRegistry.requireReadySessionRecord(context);
    }

    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        bindingRegistry.cancelPendingOperations();
        executionDispatcher.cancelPendingOperations();
        executionReconciler.cancelPendingOperations();
        observationCoordinator.close();
        scheduler.shutdownNow();
        renewalScheduler.shutdownNow();
        provisioner.close();
    }

    private CompletionStage<RuntimeScope> resolveScope(
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        return resolveScope(harnessSessionId, false, authority);
    }

    private CompletionStage<RuntimeScope> resolveScope(
            String harnessSessionId, boolean admission, RuntimeLifecycleAuthority authority) {
        return RuntimeBrokerSupport.resolveScope(sessionResolver, harnessSessionId, admission, authority);
    }

    private RuntimeProvisionRequest provisionRequest(
            RuntimeScope scope, String harnessSessionId) {
        try {
            return provisioner.createRequest(scope,
                    "session".equals(scope.getIsolationClass())
                            ? harnessSessionId : null,
                    harnessSessionId);
        } catch (IllegalArgumentException exception) {
            // A managed-context provisioner refuses a scope it cannot place,
            // such as one without a storage ID, rather than fall back.
            // Managed コンテキスト用のプロビジョナーは、ストレージ ID がない場合など、配置できないスコープ
            // を拒否し、別の配置先にはフォールバックしない。
            throw new RuntimeBrokerException(400, "runtime_placement_invalid",
                    "Runtime placement is invalid", false, exception);
        }
    }

    private String nextExecutionId() {
        return BrokerValues.requireId(executionIdSupplier.get(),
                "executionCallId");
    }

    private boolean shouldDriveDispatch(ToolExecutionRecord record) {
        // The repository judges the lease: claimDispatch leaves a live claim
        // alone and fences a lapsed EXECUTING or CANCEL_REQUESTED record.
        // リースの判定はリポジトリが担う。claimDispatch は有効な操作権には触れず、操作権が失効した
        // EXECUTING または CANCEL_REQUESTED の記録をフェンスする。
        return !record.isTerminal()
                && record.getState() != ToolExecutionRecord.State.UNKNOWN;
    }

    // Renewals run their synchronous JDBC on their own pool, so a stalled
    // tick no longer occupies the coordination thread, and a second thread
    // absorbs one slow call. That is not isolation: the tick holds its
    // claim's monitor while parked, and the fence and settlement paths take
    // that monitor from coordination tasks, so a long stall can still block
    // coordination behind it (#13275).
    // 更新時の同期 JDBC 呼び出しは専用プールで実行するため、定期更新の停滞が調整スレッド自体を占有する
    // ことはなく、遅い呼び出しが 1 件なら 2 本目のスレッドで処理を続けられる。ただし完全に独立では
    // ない。定期更新は待機中も操作権のモニターを保持し、フェンシングと確定処理は調整タスクから同じ
    // モニターを取得する。長く停滞すれば調整処理もその後ろで待つことがある（#13275）。
    private static ScheduledExecutorService newRenewalScheduler() {
        ScheduledThreadPoolExecutor executor =
                new ScheduledThreadPoolExecutor(2,
                        runnable -> {
                            Thread thread = new Thread(runnable,
                                    "qwen-runtime-broker-lease-renewal");
                            thread.setDaemon(true);
                            return thread;
                        });
        executor.setRemoveOnCancelPolicy(true);
        return executor;
    }
}
