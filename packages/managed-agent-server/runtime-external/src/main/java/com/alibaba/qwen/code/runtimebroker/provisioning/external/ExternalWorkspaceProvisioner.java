package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceAcquisitionVerifier;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalWorkspaceRecoverySupport;

import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

/**
 * Workspace-shared workers whose Workspace is either registered durable
 * storage or an ephemeral directory owned by the original Sandbox.
 *
 * <p>This is internal provisioning, acquisition proof and drain plumbing, not
 * a public Hosted profile. It mints the shipped {@code managed-context/1} boot
 * plus the admitted {@code storage} member. Acquisition additionally requires
 * positive current storage continuity and independent original-worker attestation.
 * Public profile activation is separately gated by the control plane. The guarded
 * drain primitive is not blanket close support: {@link #supportsDrainedStop()}
 * stays {@code false}; kind eligibility never substitutes for saved-binding proof.
 *
 * <p>Trust boundary: the request only names a tenant-bound alias. Provider
 * identity, physical key, registration revision, alias path and mount root come
 * from {@link ExternalStorageRegistry}, never from the request, the provider
 * reply or the boot document. Any disagreement is a permanent refusal.
 *
 * 日本語
 * Workspace 内で共有するワーカー。Workspace は登録済みの永続ストレージか、元の Sandbox が所有する一時ディレクトリのどちらかである。
 *
 * <p>ここは内部のプロビジョニング、取得証拠の検証、ドレイン用の処理であり、Hosted の公開プロファイルではない。
 * 同梱の {@code managed-context/1} 起動文書に、許可された {@code storage}
 * メンバーを加えて発行する。取得時には、現在のストレージ継続性を裏付ける証拠と、元のワーカーによる独立したアテステーションも
 * 必要となる。公開プロファイルの有効化はコントロールプレーンが別途判定する。検査付きドレインがあっても、
 * あらゆるクローズをサポートするわけではない。{@link #supportsDrainedStop()} は
 * {@code false} を保ち、該当する種別であることを保存済みの紐付けの証拠の代わりにしない。
 *
 * <p>信頼の境界として、要求が指定するのはテナントに紐付いた別名だけとする。プロバイダー ID、物理キー、
 * 登録リビジョン、別名のパス、マウントルートは {@link ExternalStorageRegistry}
 * から取り、要求、プロバイダー応答、起動文書の値を採用しない。食い違いはすべて確定した拒否となる。
 */
public final class ExternalWorkspaceProvisioner extends ExternalRuntimeProvisioner
        implements ExternalWorkspaceAcquisitionVerifier,
        ExternalWorkspaceRecoverySupport {
    public static final String KIND = "external-workspace";
    private static final List<String> CONTINUITY = List.of("confirms", "denies", "unknown");
    /**
     * The evidence members this profile verifies. The design's wider set also
     * names {@code mountNonce}; the persisted registration cannot carry it yet
     * (S2), so it is refused rather than ignored and this tuple is the one both
     * documents state.
     *
     * 日本語
     * このプロファイルが検証する証拠のフィールド。設計上は {@code mountNonce} も含み得るが、
     * 永続化される登録情報ではまだ保持できない（S2）。無視せず拒否し、双方の文書で同じ組み合わせを定めている。
     */
    private static final Set<String> EVIDENCE_KEYS =
            Set.of("storageRef", "mountRoot", "continuity");
    private final ExternalStorageRegistry registry;
    private final ExternalRuntimeClient client;
    private final String provider;

    public ExternalWorkspaceProvisioner(ExternalRuntimeClient client, ExternalStorageRegistry registry,
            String providerId, Duration startupTimeout) {
        super(client, providerId, startupTimeout);
        this.registry = Objects.requireNonNull(registry, "registry");
        this.client = client;
        this.provider = providerId;
    }

    @Override
    public String kind() {
        return KIND;
    }

    /** Structural selection only; not acquisition or execution authority. （構造に基づく選択だけを行う。取得権限や実行権限は付与しない。） */
    public static boolean isWorkspaceRequest(RuntimeProvisionRequest request) {
        return WorkspaceExecutionProfile.isExternalWorkspaceRequest(request);
    }

    /** The external foreground-Shell placement carries its own handle version. （外部フォアグラウンド Shell の配置には専用のハンドルバージョンを使う。） */
    @Override
    protected int handleVersion(RuntimeProvisionRequest request) {
        return WorkspaceExecutionProfile.isExternalShellRequest(request)
                ? WorkspaceExecutionProfile.EXTERNAL_SHELL_HANDLE_VERSION : HANDLE_VERSION;
    }

    /**
     * Startup recovery sees only the handle, so both external Workspace
     * versions are recoverable; the per-request check still refuses a files
     * handle for a Shell request and the reverse.
     *
     * 日本語
     * 起動時の復旧で参照できるのはハンドルだけなので、外部 Workspace の両方のバージョンを復旧可能とする。
     * 要求ごとの検証では、Shell の要求にファイル用ハンドルを使う場合と、その逆を引き続き拒否する。
     */
    @Override
    protected boolean admitsHandleVersion(int version) {
        return version == HANDLE_VERSION
                || version == WorkspaceExecutionProfile.EXTERNAL_SHELL_HANDLE_VERSION;
    }

    @Override
    protected boolean supportsReattach(RuntimeProvisionRequest request) {
        // Only the resident Workspace profile reattaches (design:
        // managed-external-reattach). The session-isolated arm keeps the
        // provision/observe shape: a provider without a reattach endpoint
        // would turn its UNKNOWN observation into a permanent conflict.
        //
        // 日本語
        // 再接続するのは常駐 Workspace プロファイルだけである（設計
        // managed-external-reattach）。Session 分離の方式では
        // provision/observe の形を保つ。再接続用エンドポイントを
        // 持たないプロバイダーに再接続させると、UNKNOWN の観測を恒久的な競合として扱ってしまう。
        return isWorkspaceRequest(request)
                && "workspace".equals(request.getScope().getIsolationClass());
    }

    /** Verifies the saved original for acquisition; never provisions a replacement. （取得時に保存済みの元のワーカーを検証する。代替ワーカーのプロビジョニングは行わない。） */
    public CompletionStage<Void> verifyAcquisition(RuntimeBindingRecord binding) {
        try {
            if (binding == null || !isWorkspaceRequest(binding.getRequest())
                    || binding.getState() != RuntimeBindingRecord.State.READY || binding.isDrainRequested()
                    || binding.getAttestationGeneration() <= 0) {
                throw refuse("external_workspace_acquisition_unverified", "Original Workspace binding is not ready.");
            }
            validatedSavedBoot(binding);
            var request = binding.getRequest();
            var seed = binding.getProvisionSeed();
            var handle = binding.getResourceHandle();
            var lease = binding.getLease();
            // Reconcile only the saved original. Unlike provision-only observation,
            // this same response must also positively confirm storage continuity.
            //
            // 日本語
            // 照合の対象は保存済みの元のワーカーだけである。プロビジョニングだけの観測と異なり、
            // 同じ応答でストレージの継続性も明確に確認しなければならない。
            return client.observe(Map.of("protocolVersion", 1,
                    "provisionRequestId", seed.getProvisionRequestId(),
                    "identity", handle.getValue().get("identity"),
                    "handle", handle.getValue().get("provider"))).thenCompose(response -> {
                        if (response == null || !Long.valueOf(1).equals(
                                BrokerValues.exactLong(response.get("protocolVersion")))) {
                            throw refuse("external_workspace_acquisition_unverified", "Original provider response is invalid.");
                        }
                        // This path brings the saved original up or repairs it,
                        // so the establishing probe runs — the same contract the
                        // base class documents for this flag.
                        //
                        // 日本語
                        // この経路は元の配置を立ち上げるか修復するので、
                        // 確立時のチェックを行う。基底クラスがこの
                        // フラグに対して定めた契約と同じである。
                        requireOriginalReady(binding, observation(request, seed, handle, response, true));
                        if (!(response.get("storage") instanceof Map<?, ?> evidence)
                                || !(binding(request).ephemeral()
                                        ? "same-runtime"
                                        : "confirms").equals(
                                                evidence.get("continuity"))) {
                            throw new RuntimeBrokerException(503, "runtime_external_unavailable",
                                "External Workspace continuity is not confirmed.", true);
                        }
                        return transport.attest(lease, request, seed);
                    }).thenAccept(attestation -> {
                        if (attestation == null
                                || !lease.getRuntimeInstanceId().equals(attestation.getRuntimeInstanceId())
                                || !seed.getGatewayIncarnation().equals(attestation.getRuntimeIncarnation())
                                || !lease.getLeaseId().equals(attestation.getLeaseId())
                                || lease.getEpoch() != attestation.getEpoch()
                                || !request.getScope().equals(attestation.getScope())
                                || !request.getStorageId().equals(attestation.getStorageId())
                                || !seed.getProvisionRequestId().equals(attestation.getProvisionRequestId())) {
                            throw refuse("runtime_broker_attestation_conflict", "Original Workspace attestation differs.");
                        }
                    });
        } catch (RuntimeException invalid) {
            return CompletableFuture.failedFuture(invalid);
        }
    }

    private static void requireOriginalReady(RuntimeBindingRecord binding, RuntimeObservation observed) {
        if (observed == null || observed.getOutcome() == RuntimeObservation.Outcome.UNKNOWN
                || observed.getOutcome() == RuntimeObservation.Outcome.STARTING) {
            throw new RuntimeBrokerException(503, "runtime_external_unavailable",
                    "Original Workspace readiness is unknown.", true);
        }
        var lease = binding.getLease();
        if (observed.getOutcome() != RuntimeObservation.Outcome.READY
                || !binding.getResourceHandle().equals(observed.getHandle())
                || !lease.getRuntimeInstanceId().equals(observed.getRuntimeInstanceId())
                || !lease.getEndpoint().equals(observed.getEndpoint())
                || !lease.getLeaseId().equals(observed.getLeaseId()) || lease.getEpoch() != observed.getEpoch()) {
            throw refuse("external_workspace_acquisition_unverified", "Original Workspace identity differs.");
        }
    }

    @Override
    public boolean supportsDrainedStopKind(String kind) {
        return KIND.equals(kind) && registry != null && client != null && transport != null;
    }

    @Override
    public RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
        return isWorkspaceRequest(binding.getRequest()) && !binding(binding.getRequest()).ephemeral() ? this : null;
    }

    @Override
    public boolean supportsDrainedStop(RuntimeBindingRecord binding) {
        try {
            validatedSavedBoot(binding);
            return !binding(binding.getRequest()).ephemeral();
        } catch (RuntimeBrokerException failure) {
            if (failure.isRetryable()) {
                throw failure;
            }
            return false;
        } catch (RuntimeException invalid) {
            return false;
        }
    }

    @Override
    public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
        try {
            if (binding == null || !binding.isDrainRequested()) {
                throw refuse("workspace_close_identity_unverified", "External Workspace drain is not authorized.");
            }
            if (binding(binding.getRequest()).ephemeral()) {
                throw refuse("ephemeral_workspace_recovery_required",
                        "Ephemeral Workspace cannot be remounted.");
            }
            Map<String, Object> boot = validatedSavedBoot(binding);
            Map<?, ?> storage = (Map<?, ?>) boot.get("storage");
            long revision = ((Number) storage.get("registrationRevision")).longValue();
            var stop = transport.stopExternalWorkspaceDrained(binding.getLease(), binding.getRequest(),
                    binding.getProvisionSeed(), revision).toCompletableFuture();
            var receipt = stop.thenApply(ignored -> new RuntimeDrainReceipt(binding.getBindingId(),
                    binding.getGeneration(), binding.getProvisionSeed().getProvisionRequestId(),
                    binding.getResourceHandle(), Instant.now()));
            receipt.whenComplete((ignored, error) -> {
                if (receipt.isCancelled()) {
                    stop.cancel(true);
                }
            });
            return receipt;
        } catch (RuntimeException invalid) {
            return CompletableFuture.failedFuture(invalid);
        }
    }

    /**
     * The registered alias id <em>is</em> the Workspace id, so selecting it makes
     * the request managed-context and carries the storage binding explicitly
     * instead of letting the boot guess one.
     *
     * <p>A scope that does not admit the Hosted Workspace capability digest is not
     * storage-bound: it keeps the base (scratch-shaped) request and fails closed in
     * {@link #validateProfile} rather than being silently re-typed as a Workspace
     * placement with an unregistered binding.
     *
     * 日本語
     * 登録済みの別名 ID <em>そのものが</em> Workspace ID である。これを選ぶと
     * 要求は managed-context となり、起動処理に推測させずストレージの紐付けを明示的に渡す。
     *
     * <p>Hosted Workspace の機能ダイジェストを受け入れないスコープはストレージに
     * 紐付いていない。未登録の紐付けを持つ Workspace 配置へ暗黙に変換せず、
     * 基底の一時環境形式の要求を維持して {@link #validateProfile} で拒否する。
     */
    @Override
    public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
        if (!WorkspaceExecutionProfile.admitsExternalWorkspaceDigest(scope.getCapabilityDigest())
                && !WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST.equals(scope.getCapabilityDigest())) {
            return super.createRequest(scope, isolationKey);
        }
        return new RuntimeProvisionRequest(scope, isolationKey, KIND, scope.getWorkspaceId());
    }

    @Override
    protected void validateProfile(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        if (!request.isManagedContext()) {
            throw refuse("external_workspace_storage_required",
                    "External Workspace provisioning requires a registered storage binding.");
        }
    }

    /**
     * The shipped worker admits a boot-v2 document only with a {@code storage}
     * member whose {@code mountRoot} equals the context {@code mountRoot}, under
     * {@code session} isolation and the Workspace capability digest.
     *
     * 日本語
     * 同梱ワーカーが boot-v2 文書を受理する条件は、{@code storage} メンバーがあり、
     * その {@code mountRoot} がコンテキストの {@code mountRoot} と等しく、
     * {@code session} 分離と Workspace の機能ダイジェストを使っていることである。
     */
    @Override
    protected Map<String, Object> bootDocument(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        ExternalStorageRegistry.RegisteredExternalStorage storage = binding(request);
        Map<String, Object> boot = new LinkedHashMap<>(ManagedContextProtocol.boot(request, seed).toWire());
        boot.put("storage", storage.bootStorage(seed));
        return Map.copyOf(boot);
    }

    /**
     * A provider may report storage continuity on {@code RUNNING}. Present evidence
     * must corroborate the registration; absent evidence keeps the phase-1
     * meaning because this profile authorizes no writes yet.
     *
     * 日本語
     * プロバイダーは {@code RUNNING} でストレージの継続性を報告できる。証拠があれば登録情報との
     * 一致を確認する。このプロファイルはまだ書き込みを許可しないため、証拠がない場合は段階 1 の扱いを維持する。
     */
    @Override
    protected RuntimeObservation observation(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, Map<String, Object> response, boolean establishing) {
        Object reported = response.get("storage");
        ExternalStorageRegistry.RegisteredExternalStorage registered = binding(request);
        // The external foreground-Shell lane is session-isolated by contract,
        // so its registration is durable even when a scratch-shaped alias
        // would otherwise be read as ephemeral. It also needs positive
        // publication readiness, which the files lane never asks for.
        //
        // 日本語
        // 外部フォアグラウンド Shell 経路は契約上 Session
        // ごとに分離される。一時環境形式の別名が通常は揮発性と
        // 解釈される場合でも、この登録は永続的である。ファイル経路では
        // 要求しない、公開機能の準備完了の明確な証拠も必要とする。
        boolean shell = WorkspaceExecutionProfile.isExternalShellRequest(request);
        if (registered.ephemeral()) {
            if (shell) {
                throw refuse("external_shell_storage_required",
                        "External foreground Shell requires durable registered storage.");
            }
            if (reported == null) {
                // Absent evidence keeps the phase-1 meaning on every state,
                // RUNNING included: this profile authorizes no writes yet.
                //
                // 日本語
                // 証拠がない場合は RUNNING を含むすべての状態で段階
                // 1 の扱いを維持する。このプロファイルはまだ書き込みを許可しない。
                return super.observation(request, seed, handle, response, establishing);
            }
            if (!"RUNNING".equals(response.get("state"))) {
                throw refuse("ephemeral_workspace_identity_mismatch",
                        "Unexpected ephemeral evidence.");
            }
            if (!(reported instanceof Map<?, ?> evidence)
                    || !evidence.keySet().equals(Set.of("kind", "provisionRequestId",
                            "runtimeIncarnation", "mountRoot", "continuity"))
                    || !"ephemeral".equals(evidence.get("kind"))
                    || !seed.getProvisionRequestId().equals(
                            evidence.get("provisionRequestId"))
                    || !seed.getGatewayIncarnation().equals(
                            evidence.get("runtimeIncarnation"))
                    || !registered.mountRoot().equals(evidence.get("mountRoot"))) {
                throw refuse("ephemeral_workspace_identity_mismatch",
                        "Ephemeral evidence does not identify the original runtime.");
            }
            if ("unknown".equals(evidence.get("continuity"))) {
                return RuntimeObservation.unknown(handle);
            }
            if (!"same-runtime".equals(evidence.get("continuity"))) {
                throw refuse("ephemeral_workspace_continuity_lost",
                        "Original ephemeral runtime continuity is lost.");
            }
            return super.observation(request, seed, handle, response, establishing);
        }
        if (reported != null || shell) {
            if (shell && reported == null) {
                // Absent continuity with RUNNING is not proof of readiness:
                // retry, adopt nothing, replace nothing. Any other state
                // (GONE included) must follow the base mapper — a vanished
                // external worker is never silently replaced.
                //
                // 日本語
                // RUNNING でもストレージの継続性を確認で
                // きなければ準備完了の証拠にはならない。再試行し、
                // 引き継ぎや置き換えは行わない。GONE を含むほかの状態の変換は
                // 基底クラスに従い、消失した外部ワーカーを暗黙に置き換えない。
                if ("RUNNING".equals(response.get("state"))) {
                    return RuntimeObservation.unknown(handle);
                }
                return super.observation(request, seed, handle, response, establishing);
            }
            if (!"RUNNING".equals(response.get("state"))
                    || !(reported instanceof Map<?, ?> evidence)) {
                throw refuse("external_storage_registration_mismatch",
                        "External storage evidence does not match the registration.");
            }
            // The registration record cannot persist a mount nonce yet, so a
            // reported nonce cannot be verified. Refuse it explicitly instead of
            // accepting a member this profile would silently ignore.
            //
            // 日本語
            // 現在の登録レコードはマウントの nonce を永続化できず、
            // 報告された値を検証できない。このプロファイルが確認で
            // きないフィールドを黙って無視せず、明示的に拒否する。
            if (evidence.containsKey("mountNonce")) {
                throw refuse("external_storage_registration_mismatch",
                        "External storage evidence carries a mount nonce this profile"
                                + " cannot verify yet.");
            }
            if (!evidence.keySet().equals(EVIDENCE_KEYS)
                    || !CONTINUITY.contains(String.valueOf(evidence.get("continuity")))) {
                throw refuse("external_storage_registration_mismatch",
                        "External storage evidence does not match the registration.");
            }
            if (!storageRef(registered).equals(evidence.get("storageRef"))
                    || !registered.mountRoot().equals(evidence.get("mountRoot"))) {
                throw refuse("external_storage_registration_mismatch",
                        "External storage evidence does not match the registration.");
            }
            if ("denies".equals(evidence.get("continuity"))) {
                throw refuse("external_storage_continuity_denied",
                        "External storage continuity is denied.");
            }
            if ("unknown".equals(evidence.get("continuity"))) {
                // Indeterminate continuity loses readiness evidence but never
                // ownership: retry, adopt nothing, replace nothing.
                //
                // 日本語
                // ストレージの継続性が不明な場合、準備完了の証拠は失われるが
                // 所有権は残る。再試行し、引き継ぎも置き換えも行わない。
                return RuntimeObservation.unknown(handle);
            }
        }
        RuntimeObservation observed = super.observation(request, seed, handle, response, establishing);
        if (!shell || !establishing || observed.getOutcome() != RuntimeObservation.Outcome.READY) {
            return observed;
        }
        // RUNNING plus confirmed continuity still does not prove the worker
        // can capture a foreground Shell: its own publication lane has to
        // answer for this exact lease, revision and incarnation. An unanswered
        // probe loses readiness, never ownership. This runs only while the
        // placement is being established or reconciled — repeating it on every
        // live confirm would add an attested exchange to each dispatch, and the
        // dispatch itself already refuses honestly against a closed channel.
        //
        // 日本語
        // RUNNING で継続性を確認しても、ワーカーがフォアグラウンド
        // Shell を収録できる証拠としては足りない。対象のリース、
        // リビジョン、プロセス世代について自身の公開経路が応答する必要がある。
        // 応答がなければ準備完了とは判断できないが、所有権は残る。
        // この検査は配置の確立・照合時だけに行う。稼働中の確認ごとに行うと、
        // 各ディスパッチでアテステーションを伴う通信が増える。
        // チャネルが閉じている場合はディスパッチ自体がすでに拒否する。
        return publicationReady(request, seed, observed, registered.registrationRevision())
                ? observed : RuntimeObservation.unknown(handle);
    }

    private boolean publicationReady(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeObservation observed, long registrationRevision) {
        RuntimeLease probe = new RuntimeLease(observed.getRuntimeInstanceId(), observed.getEndpoint(),
                seed.getToken(), observed.getLeaseId(), observed.getEpoch());
        try {
            return Boolean.TRUE.equals(transport
                    .externalPublicationReady(probe, request, seed, registrationRevision)
                    .toCompletableFuture().join());
        } catch (RuntimeException failure) {
            return false;
        }
    }

    /**
     * The canonical storage identity digest the provider echoes as
     * {@code storageRef}: sorted-key JSON of the registered identity, SHA-256,
     * lowercase hex. The token-free discipline is the same one the handle uses.
     *
     * 日本語
     * プロバイダーが {@code storageRef} として返す、ストレージ識別情報の正規ダイジェスト。
     * 登録済み識別情報のキーを整列して JSON にし、SHA-256 を小文字の 16 進数で表す。ハンドルと同様、トークンは含めない。
     */
    static String storageRef(ExternalStorageRegistry.RegisteredExternalStorage storage) {
        // Canonical JSON (members sorted by name, integers as JSON integers,
        // SHA-256 lowercase hex) over exactly the registered identity tuple the
        // design documents: providerId, physicalKey, registrationRevision.
        //
        // 日本語
        // 設計で定めた登録済み識別情報の組、providerId、physicalKey、
        // registrationRevision だけについて正規化 JSON を作る。
        // メンバーを名前順に整列し、整数は JSON の整数で表し、SHA-256 は小文字の 16 進数とする。
        return canonicalDigest(Map.of(
                "providerId", storage.providerId(),
                "physicalKey", storage.physicalKey(),
                "registrationRevision", storage.registrationRevision()));
    }

    private ExternalStorageRegistry.RegisteredExternalStorage binding(RuntimeProvisionRequest request) {
        String tenant = request.getScope().getTenantId();
        String alias = request.getStorageId();
        Optional<ExternalStorageRegistry.RegisteredExternalStorage> found;
        try {
            found = registry.find(tenant, alias);
        } catch (RuntimeBrokerException error) {
            throw error;
        } catch (RuntimeException failure) {
            // A registry read that could not complete is not evidence of absence:
            // keep the placement adoptable so the Broker retries it.
            //
            // 日本語
            // レジストリの読み取りを完了できなかったことは、不在の証拠ではない。
            // Broker が再試行できるよう配置を引き継ぎ可能な状態に保つ。
            throw new RuntimeBrokerException(503, "runtime_external_unavailable",
                    "External Runtime provider is unavailable.", true);
        }
        if (found.isEmpty()) {
            throw refuse("external_storage_registration_not_found",
                    "No external storage registration matches this Workspace.");
        }
        ExternalStorageRegistry.RegisteredExternalStorage storage = found.get();
        if (storage.ephemeral() && !tenant.equals(storage.ephemeralTenantId())
                || !alias.equals(storage.tenantWorkspaceId())
                || !request.getScope().getWorkspaceId().equals(storage.tenantWorkspaceId())
                || !provider.equals(storage.providerId())
                || !request.getScope().getCanonicalCwd().equals(storage.mountRoot())
                || (!WorkspaceExecutionProfile.admitsExternalWorkspaceDigest(request.getScope().getCapabilityDigest())
                        && !WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST.equals(request.getScope().getCapabilityDigest()))) {
            throw refuse("external_storage_registration_mismatch",
                    "The external storage registration does not match this placement.");
        }
        return storage;
    }

    private static RuntimeBrokerException refuse(String code, String message) {
        return new RuntimeBrokerException(409, code, message, false);
    }
}
