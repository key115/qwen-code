package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.HarnessOwnership;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceRelativePath;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedExtensionCommandProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedExtensionProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHookProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedMcpProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedMonitorProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedShellProtocol;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedTerminalProtocol;

import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Function;

// 【補足】このファイルの役割: Runtime ブローカーとワーカー（ツールを実際に実行するプロセス）の間の通信
// （RuntimeTransport）を包むデコレーター。実際の HTTP 通信は delegate（WorkspacePhysicalTransport）が行い、
// このクラスは「Workspace ストレージを使うセッション」について、送信の直前に必ず次を確認する:
// - そのセッション・ワーカー割り当て（バインディング）・リースが DB の記録と一致しているか（context()）
// - そのセッションが今 Workspace ストレージの使用権（ownership / holder）を持っているか（assertHeld()）
// 確認に失敗したら workspace_unavailable 等で拒否し、古いワーカーや別セッションのワーカーへ
// ツール実行・ファイル操作を送ってしまう事故を防ぐ。
// 生成元: server の config/runtime/EmbeddedRuntimeBroker.java（Workspace Runtime がある構成のみ）。
// 用語:
// - managed(session): Workspace 実行用の機能指紋（capabilityDigest）を持つセッション。そうでなければ大半はそのまま委譲。
// - external(context): 外部 Workspace（他のプロバイダーが管理するワーカー）。使用権の確認方法が異なる。
// - v3 / v4: ワーカーとのツール実行プロトコルの版（実行結果の「キャプチャ」= 出力の確実な記録に対応した版）。
// - ownership（WorkspaceExecutionStore）: どのセッションがストレージを使用中かを DB で管理するストア。
public final class WorkspaceRuntimeTransport implements RuntimeTransport {
    private final WorkspacePhysicalTransport delegate;
    private final WorkspaceRuntimeResolver resolver;
    private final Function<String, ContextBinding> savedBindings;
    private final WorkspaceExecutionStore ownership;
    private final RuntimeBindingRepository bindings;
    private final RuntimeSessionRepository sessions;
    private final Function<RuntimeBindingRecord, CompletionStage<Void>> verifyExternalAcquisition;
    // READY Sessions whose mount went back early (#13800): the worker still
    // holds their installation, so their full release must reach it even
    // though the holder is already gone. In memory only — a Broker restart
    // drops the debt and leaves it to the worker's own lifetime.
    // マウントを早期に返却した READY の Session（#13800）。ワーカーにはまだインストール済みの状態が
    // 残るので、保有者が消失済みでも完全解放をワーカーに届ける必要がある。この責務はメモリにのみ保持
    // し、Broker の再起動で失われた後はワーカー自身の存続期間に委ねる。
    private final Set<String> detachOwed = ConcurrentHashMap.newKeySet();

    // 【補足】コンストラクタは 3 種類。
    // 1. 下の 6 引数版の簡略形: 外部 Workspace の取得確認は常に失敗（外部 Workspace を使わない構成・テスト用）。
    // 2. 6 引数版（本番の EmbeddedRuntimeBroker が使う）: verifyExternalAcquisition に外部ワーカーの検証処理を渡す。
    // 3. resolver なし版: 保存済みのバインディングだけで動く（authorize=true の確認は使えない）【推測】保守コマンド・テスト用。
    public WorkspaceRuntimeTransport(WorkspacePhysicalTransport delegate, WorkspaceRuntimeResolver resolver,
            WorkspaceExecutionStore ownership, RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions) {
        this(delegate, resolver, ownership, bindings, sessions,
                ignored -> CompletableFuture.failedFuture(WorkspaceExecutionStore.unavailable()));
    }

    public WorkspaceRuntimeTransport(WorkspacePhysicalTransport delegate,
            WorkspaceRuntimeResolver resolver,
            WorkspaceExecutionStore ownership, RuntimeBindingRepository bindings, RuntimeSessionRepository sessions,
            Function<RuntimeBindingRecord, CompletionStage<Void>> verifyExternalAcquisition) {
        this.verifyExternalAcquisition = Objects.requireNonNull(verifyExternalAcquisition);
        this.delegate = delegate;
        this.resolver = resolver;
        this.savedBindings = resolver::savedBinding;
        this.ownership = ownership;
        this.bindings = bindings;
        this.sessions = sessions;
    }

    public WorkspaceRuntimeTransport(WorkspacePhysicalTransport delegate, WorkspaceExecutionStore ownership,
            RuntimeBindingRepository bindings, RuntimeSessionRepository sessions,
            Function<String, ContextBinding> savedBindings) {
        this.delegate = delegate;
        this.resolver = null;
        this.ownership = ownership;
        this.bindings = bindings;
        this.sessions = sessions;
        this.savedBindings = savedBindings;
        this.verifyExternalAcquisition = ignored -> CompletableFuture.failedFuture(WorkspaceExecutionStore.unavailable());
    }

    @Override
    public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease,
            RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return delegate.attest(lease, request, seed);
    }

    @Override
    public CompletionStage<Void> reclaimMcp(RuntimeLease lease, RuntimeSession session) {
        return delegate.reclaimMcp(lease, session);
    }

    // 【補足】ワーカーから MCP サーバーの定義一覧を取得する。渡されたバインディングが DB の最新と完全に一致し
    // （同じ世代・要求・シード・リース、READY、ドレイン要求なし）、ローカルプロセス（または拡張対応の SSH）で
    // Workspace 実行用であるときだけ許可する。
    @Override
    public CompletionStage<List<Map<String, Object>>> mcpDefinitions(RuntimeBindingRecord runtime) {
        RuntimeBindingRecord current = bindings.findById(runtime.getBindingId());
        if (current == null || current.getGeneration() != runtime.getGeneration()
                || !current.getRequest().equals(runtime.getRequest())
                || !Objects.equals(current.getProvisionSeed(), runtime.getProvisionSeed())
                || current.getState() != RuntimeBindingRecord.State.READY
                || current.isDrainRequested() || current.getLease() == null
                || !sameLease(current.getLease(), runtime.getLease())
                || !RuntimeProviderKinds.LOCAL_PROCESS.equals(current.getRequest().getProvisionerKind())
                && !(RuntimeProviderKinds.SSH_PROCESS.equals(current.getRequest().getProvisionerKind())
                        && ManagedExtensionExecutionProfile.admits(current.getRequest().getScope().getCapabilityDigest()))
                || !WorkspaceExecutionProfile.admitsCapabilityDigest(current.getRequest().getScope().getCapabilityDigest())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return delegate.mcpDefinitions(current);
    }

    // 【補足】拡張パッケージの操作（インストール等）をワーカーへ送る。外部 Workspace は非対応。
    // バインディングが最新・リース一致・READY であること（回復操作なら DRAINING も可）、
    // 保存済みの Workspace 情報（tenant・Workspace・世代・ストレージ）と一致し、このセッション専用であることを確認する。
    @Override
    public CompletionStage<Map<String, Object>> extensionControl(RuntimeBindingRecord runtime,
            String harnessSessionId, Map<String, Object> operation) {
        RuntimeBindingRecord current = bindings.findById(runtime.getBindingId());
        if (current != null && RuntimeProviderKinds.EXTERNAL_WORKSPACE
                .equals(current.getRequest().getProvisionerKind())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        ContextBinding saved = savedBindings.apply(harnessSessionId);
        boolean recovery = ManagedExtensionProtocol.isRecovery(operation);
        if (current == null || current.getGeneration() != runtime.getGeneration()
                || !current.getRequest().equals(runtime.getRequest())
                || !Objects.equals(current.getProvisionSeed(), runtime.getProvisionSeed())
                || current.getLease() == null || !sameLease(current.getLease(), runtime.getLease())
                || current.getState() != RuntimeBindingRecord.State.READY
                && !(recovery && current.getState() == RuntimeBindingRecord.State.DRAINING)
                || !recovery && current.isDrainRequested() || saved == null
                || !saved.getTenantId().equals(current.getRequest().getScope().getTenantId())
                || !saved.getWorkspaceId().equals(current.getRequest().getScope().getWorkspaceId())
                || !Long.toString(saved.getWorkspaceGeneration()).equals(current.getRequest().getScope().getWorkspaceGeneration())
                || !saved.getStorageId().equals(current.getRequest().getStorageId())
                || !harnessSessionId.equals(current.getRequest().getIsolationKey())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return delegate.extensionControl(current, harnessSessionId, saved, operation);
    }

    // 【補足】セッションがワーカーを使い始める（取得する）ときの処理。Workspace セッションでは:
    // - 外部 Workspace: 外部実行の許可を確認 → 外部ワーカーを検証 → ストレージの使用権を取得 →
    //   ワーカーにコンテキストをインストール → Workspace を有効化 → 再度検証 → 使用権が残っていることを確認。
    // - ローカル/SSH: 作業ディレクトリが存在する（SSH ならインストール可能）ことを先に確認 → 使用権を取得 →
    //   コンテキストのインストールと有効化 → 使用権の再確認。
    // 使用権を取った後に失敗した場合は 503 runtime_session_acquire_failed（acquireUncertain）とし、使用権は解放しない
    // （ワーカー側で何が起きたか分からないため、安全側に倒して後の回復処理に任せる）。
    // UUID.nameUUIDFromBytes はランタイムセッション ID から決定的な UUID を作る（再試行しても同じ ID になる）。
    @Override
    public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            return delegate.acquire(lease, session);
        }
        Context context = context(lease, session, true);
        if (external(context)) {
            ownership.requireExternalExecution(context.binding());
            return verifyExternalAcquisition.apply(context.runtime()).thenCompose(ignored -> {
                ownership.claim(context.binding(), context.session(), context.runtime(), bindings);
                try {
                    return delegate.installContext(context.runtime(), context.session(),
                            UUID.nameUUIDFromBytes(session.getRuntimeSessionId().getBytes(StandardCharsets.UTF_8)).toString(),
                            context.binding())
                            .thenCompose(installed -> delegate.activateWorkspace(context.runtime(), context.session(), context.binding(), true))
                            .thenCompose(activated -> verifyExternalAcquisition.apply(context.runtime()))
                            .thenAccept(verified -> {
                                context(lease, session, true);
                                assertHeld(context);
                            }).exceptionally(error -> { throw acquireUncertain(error); });
                } catch (RuntimeException error) {
                    throw acquireUncertain(error);
                }
            });
        }
        // Reject a missing directory before a new claim can strand storage ownership.
        // 新しい処理権を取得してストレージの所有権だけが取り残される前に、ディレクトリの欠落を拒否する。
        if (RuntimeProviderKinds.LOCAL_PROCESS.equals(context.runtime().getRequest().getProvisionerKind())) {
            WorkspaceRuntimeResolver.requireDirectory(session.getScope().getCanonicalCwd(), context.binding().getCwdRelative());
        } else if (RuntimeProviderKinds.SSH_PROCESS.equals(context.runtime().getRequest().getProvisionerKind()) && resolver != null) {
            try {
                resolver.verifyInstallable(context.binding(), context.binding().getCwdRelative());
            } catch (RuntimeBrokerException error) {
                // Nothing is claimed yet, so the probe verdict is a definite
                // refusal: surface the workspace_unavailable contract the
                // Hosted tool turn recognizes instead of the ssh_runtime_*
                // verdict an unrecognized code would park into Session
                // recovery. The original verdict stays as the cause.
                // まだ何も取得していないので、検査の拒否は確定的である。Hosted のツール Turn が識別できる
                // workspace_unavailable の契約で返す。未認識の ssh_runtime_* コードのままでは Session
                // 復旧で保留される。元の判定は原因として残す。
                throw WorkspaceExecutionStore.unavailable(error);
            }
        } else {
            throw WorkspaceExecutionStore.unavailable();
        }
        ownership.claim(context.binding(), context.session());
        // Failure retains ownership: a missing response cannot prove the worker did nothing.
        // 失敗時は所有権を維持する。応答がないだけでは、ワーカーが何もしなかったとは証明できない。
        try {
            return delegate.installContext(context.runtime(), context.session(),
                    UUID.nameUUIDFromBytes(session.getRuntimeSessionId().getBytes(StandardCharsets.UTF_8))
                            .toString(), context.binding())
                    .thenCompose(ignored -> delegate.activateWorkspace(context.runtime(), context.session(),
                            context.binding(), true))
                    .thenAccept(ignored -> {
                        context(lease, session, true);
                        assertHeld(context);
                    })
                    .exceptionally(error -> {
                        throw acquireUncertain(error);
                    });
        } catch (RuntimeException error) {
            throw acquireUncertain(error);
        }
    }

    private static RuntimeBrokerException acquireUncertain(Throwable cause) {
        return new RuntimeBrokerException(503, "runtime_session_acquire_failed",
                "Workspace acquisition failed after storage was claimed.", false, cause);
    }

    // 【補足】ツール実行をワーカーへ送る。reference は実行内容（toolName、input、promptId 等）を表す Map。
    // 1. Workspace セッションなら、送信前に一致確認・外部 Workspace で許されるツールか・使用権を確認する。
    //    ここで失敗した場合は例外にせず「not_started（未開始）」の結果を返す（まだ何も実行していないことが確実なので、
    //    呼び出し側は安全にエラーとして扱える）。
    // 2. v3 プロトコル（runtimeProtocol=3）は run_shell_command 専用で、出力の完全なキャプチャを要求する
    //    capture 情報を付けて executeV3 で送る。応答が settled（確定）でなければ使用不可とする。
    // 3. それ以外は従来の execute にそのまま委譲。
    @Override
    public CompletionStage<Map<String, Object>> execute(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference) {
        Context captureContext = null;
        if (managed(session)) {
            try {
                Context context = context(lease, session, true);
                requireExternalFile(context, reference);
                ownership.requireExternalExecution(context.binding());
                if (external(context) && context.session().getState() != RuntimeSessionRecord.State.READY) {
                    throw WorkspaceExecutionStore.unavailable();
                }
                assertHeld(context);
                if (v3(reference)) {
                    captureContext = requireLocalCapture(context);
                }
            } catch (RuntimeException error) {
                // These checks precede HTTP dispatch, so no tool could have started.
                // これらの検査は HTTP での送信前に行うため、まだどのツールも開始していない。
                String code = error instanceof RuntimeBrokerException refusal
                        ? refusal.getCode() : "workspace_unavailable";
                Map<String, Object> result = new LinkedHashMap<>(Map.of("executionStatus", "not_started",
                        "responseParts", List.of(), "error", Map.of("type", code,
                                "message", "Workspace execution was refused before dispatch.")));
                if (v3(reference)) {
                    result.put("capture", null);
                }
                return CompletableFuture.completedFuture(result);
            }
        }
        if (v3(reference)) {
            if (captureContext == null || !"run_shell_command".equals(reference.get("toolName"))) {
                throw WorkspaceExecutionStore.unavailable();
            }
            Map<String, Object> capture = Map.of("tenantId", session.getScope().getTenantId(),
                    "sessionId", session.getHarnessSessionId(), "turnId", reference.get("promptId"),
                    "executionCallId", reference.get("executionCallId"),
                    "bindingGeneration", Long.toString(captureContext.runtime().getGeneration()),
                    "capturePolicy", "complete_required");
            return delegate.executeV3(lease, session, wireReference(reference), capture).thenApply(answer -> {
                if (!"settled".equals(answer.get("state")) || !(answer.get("result") instanceof Map<?, ?>)) {
                    throw WorkspaceExecutionStore.unavailable();
                }
                @SuppressWarnings("unchecked")
                Map<String, Object> result = (Map<String, Object>) answer.get("result");
                return result;
            });
        }
        return delegate.execute(lease, session, reference);
    }

    @Override
    public CompletionStage<Void> installPublication(RuntimeLease lease,
            RuntimeSession session, RuntimePublicationGrant grant) {
        Context context = requireOwnedContext(lease, session);
        // The external worker holds no control-plane credential; the Broker is
        // that publication's producer, so a grant is never installed there.
        // 外部ワーカーは制御プレーンの資格情報を保持しない。この公開処理の生成元は Broker なので、
        // ワーカーに権限を設定しない。
        if (external(context)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        assertHeld(context);
        return delegate.installPublication(lease, session, grant);
    }

    // 【補足】v3 プロトコルでの直接実行。使用権の確認に失敗したら、settled + not_started の結果を返す（例外にしない）。
    @Override
    public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> payload, Map<String, Object> capture) {
        try {
            requireOwnedWorkspace(lease, session);
        } catch (RuntimeException error) {
            String code = error instanceof RuntimeBrokerException refusal
                    ? refusal.getCode() : "workspace_unavailable";
            Map<String, Object> result = new LinkedHashMap<>(Map.of("executionStatus", "not_started",
                    "responseParts", List.of(), "error", Map.of("type", code,
                            "message", "Workspace execution was refused before dispatch.")));
            result.put("capture", null);
            return CompletableFuture.completedFuture(Map.of("state", "settled", "result", result));
        }
        return delegate.executeV3(lease, session, reference, payload, capture);
    }

    // 【補足】以下の statusV3 / cancelV3 / acknowledge* / *V4 は、既に開始した実行の状態取得・取消・受領確認。
    // 開始後の操作なので、使用権までは要求せず「元のワーカー割り当てと一致するか」（requireOriginalRuntime）だけを確認する
    // （ストレージの使用権が既に返却されていても、実行結果の回収はできる必要があるため）。
    @Override
    public CompletionStage<Map<String, Object>> statusV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            long afterSequence) {
        requireOriginalRuntime(lease, session);
        return delegate.statusV3(lease, session, reference, afterSequence);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancelV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference) {
        requireOriginalRuntime(lease, session);
        return delegate.cancelV3(lease, session, reference);
    }

    @Override
    public CompletionStage<Void> acknowledgeV2(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference) {
        if (!managed(session)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Context context = context(lease, session, false);
        if (external(context)) {
            ownership.assertOriginalExternal(context.binding(), context.session(), context.runtime(), bindings);
        }
        return delegate.acknowledgeV2(lease, session, reference);
    }

    // 【補足】v4 プロトコルでの実行。使用権を確認し、capture 未指定で v3 形式の参照なら executeV3 と同じ capture 情報を補う。
    @Override
    public CompletionStage<Map<String, Object>> executeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> payload,
            Map<String, Object> capture) {
        requireOwnedWorkspace(lease, session);
        if (capture == null && v3(reference)) {
            Context original = context(lease, session, true);
            Context held = requireLocalCapture(original);
            capture =
                    Map.of(
                            "tenantId",
                            session.getScope().getTenantId(),
                            "sessionId",
                            session.getHarnessSessionId(),
                            "turnId",
                            reference.get("promptId"),
                            "executionCallId",
                            reference.get("executionCallId"),
                            "bindingGeneration",
                            Long.toString(held.runtime().getGeneration()),
                            "capturePolicy",
                            "complete_required");
        }
        return delegate.executeV4(lease, session, reference, payload, capture);
    }

    @Override
    public CompletionStage<Map<String, Object>> statusV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            long afterSequence) {
        requireOriginalRuntime(lease, session);
        return delegate.statusV4(lease, session, reference, afterSequence);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancelV4(
            RuntimeLease lease, RuntimeSession session, Map<String, Object> reference) {
        requireOriginalRuntime(lease, session);
        return delegate.cancelV4(lease, session, reference);
    }

    @Override
    public CompletionStage<Void> acknowledgeV4(
            RuntimeLease lease,
            RuntimeSession session,
            Map<String, Object> reference,
            Map<String, Object> result,
            Map<String, Object> receipt) {
        requireOriginalRuntime(lease, session);
        return delegate.acknowledgeV4(lease, session, reference, result, receipt);
    }

    @Override
    public CompletionStage<Map<String, Object>> acknowledgeV3(RuntimeLease lease,
            RuntimeSession session, Map<String, Object> reference,
            Map<String, Object> receipt) {
        requireOriginalRuntime(lease, session);
        return delegate.acknowledgeV3(lease, session, reference, receipt);
    }

    // 【補足】確認ヘルパー:
    // - requireOwnedWorkspace: 一致確認 + 使用権の確認（新しい実行を始める前）
    // - requireOwnedContext: 一致確認のみ。外部 Workspace は Shell 用の要求でなければ拒否
    // - requireOriginalRuntime: 保存済み情報との一致確認のみ（authorize=false。開始済みの実行の後続操作用）
    private void requireOwnedWorkspace(RuntimeLease lease, RuntimeSession session) {
        assertHeld(requireOwnedContext(lease, session));
    }

    private Context requireOwnedContext(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Context context = context(lease, session, true);
        if (external(context)
                && !WorkspaceExecutionProfile.isExternalShellRequest(context.runtime().getRequest())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return context;
    }

    private void requireOriginalRuntime(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        context(lease, session, false);
    }

    // 【補足】installPublisher / detachPublisher: ワーカーが実行出力を書き出す先（publisher）の登録・解除。
    // writerGeneration は書き込み側の世代で、古い書き込み手を区別する。ローカル/SSH ワーカーのみ対応。
    @Override
    public CompletionStage<Map<String, Object>> installPublisher(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> publisher, Long writerGeneration) {
        if (!managed(session)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Context context = requireLocalCapture(context(lease, session, true));
        assertHeld(context);
        return delegate.installPublisherV3(lease, session, publisher, writerGeneration);
    }

    @Override
    public CompletionStage<Void> detachPublisher(
            RuntimeLease lease, RuntimeSession session, Long writerGeneration) {
        if (!managed(session)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        requireLocalCapture(context(lease, session, false));
        return delegate.detachPublisherV3(lease, session, writerGeneration);
    }

    @Override
    public CompletionStage<Map<String, Object>> pullObservations(
            RuntimeLease lease, String executionCallId, long afterSeq,
            long ackThrough, int waitMs, int maxEntries) {
        return delegate.pullObservationsV3(
                lease, executionCallId, afterSeq, ackThrough, waitMs, maxEntries);
    }

    // 【補足】acknowledge / status / cancel（v3）は、ワーカーの応答を projectStatus で state と result だけに絞って返す
    // （ワーカー固有の余分な項目を呼び出し側に漏らさないため）。
    @Override
    public CompletionStage<Map<String, Object>> acknowledge(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference, Map<String, Object> receipt) {
        if (!managed(session) || !v3(reference)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        Context context = context(lease, session, false);
        if (WorkspaceExecutionProfile.isExternalShellRequest(context.runtime().getRequest())) {
            // The external worker holds no control-plane credential: this lane's
            // publication lives in the control plane and the Broker is its
            // producer. The ownership proof still runs; only the local-capture
            // requirement belongs to the other lane.
            // 外部ワーカーは制御プレーンの資格情報を持たない。この経路の公開処理は制御プレーン内にあり、
            // Broker が生成元となる。所有権の証明は引き続き行い、ローカルでのキャプチャを必須とする条件
            // だけが別経路に属する。
            assertHeld(context);
        } else {
            requireLocalCapture(context);
        }
        return delegate.acknowledgeV3(lease, session, wireReference(reference), receipt)
                .thenApply(WorkspaceRuntimeTransport::projectStatus);
    }

    @Override
    public CompletionStage<Map<String, Object>> status(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference, long afterSequence) {
        if (v3(reference)) {
            if (!managed(session)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            requireLocalCapture(context(lease, session, false));
            return delegate.statusV3(lease, session, wireReference(reference), afterSequence)
                    .thenApply(WorkspaceRuntimeTransport::projectStatus);
        }
        return delegate.status(lease, session, reference, afterSequence);
    }

    @Override
    public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> reference) {
        if (v3(reference)) {
            if (!managed(session)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            requireLocalCapture(context(lease, session, false));
            return delegate.cancelV3(lease, session, wireReference(reference))
                    .thenApply(WorkspaceRuntimeTransport::projectStatus);
        }
        return delegate.cancel(lease, session, reference);
    }

    // 【補足】reference の runtimeProtocol が整数 3 か（Integer.valueOf(3).equals で null 安全に比較）。
    private static boolean v3(Map<String, Object> reference) {
        return Integer.valueOf(3).equals(reference.get("runtimeProtocol"));
    }

    // 【補足】出力キャプチャはローカルプロセスか SSH のワーカーでのみ対応。それ以外（外部 Workspace 等）は拒否。
    private static Context requireLocalCapture(Context context) {
        if (!Set.of(RuntimeProviderKinds.LOCAL_PROCESS, RuntimeProviderKinds.SSH_PROCESS)
                .contains(context.runtime().getRequest().getProvisionerKind())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return context;
    }

    // 【補足】ワーカーへ送る参照情報を、必要な項目だけに絞った不変 Map に作り直す。
    // inputDigest は送信時のキー名 argsDigest に名前を変える（ワーカー側プロトコルの名前に合わせる）。
    private static Map<String, Object> wireReference(Map<String, Object> reference) {
        Map<String, Object> wire = new LinkedHashMap<>();
        for (String field : List.of("sessionId", "promptId", "callId", "toolName", "input")) {
            if (reference.containsKey(field)) {
                wire.put(field, reference.get(field));
            }
        }
        wire.put("argsDigest", reference.get("inputDigest"));
        return Map.copyOf(wire);
    }

    private static Map<String, Object> projectStatus(Map<String, Object> answer) {
        Map<String, Object> status = new LinkedHashMap<>();
        status.put("state", answer.get("state"));
        if (answer.containsKey("result")) {
            status.put("result", answer.get("result"));
        }
        return Map.copyOf(status);
    }

    // 【補足】ツール実行以外の制御操作（ファイル履歴・MCP・フック・Shell・モニター・ターミナル等）をワーカーへ送る。
    // operation の "kind" / "action" で種類を表す。分岐の概要:
    // 1. 拡張操作はここでは受け付けない（extensionControl 経由が必須）→ 400
    // 2. 外部 Workspace: 許可された操作だけ（requireExternalControl）。snapshot は使用権の存在、他は外部実行の許可と使用権を確認。
    // 3. SSH ワーカーは、拡張系・history・raw-file-history・workspace-context 以外の制御に非対応 → 501
    // 4. MCP / フック / 拡張コマンド / Shell / モニター / ターミナル: 各プロトコルでセッションとの対応を検証し、
    //    回復操作（recovery）なら DRAINING 中でも可、ただし使用権が無ければ 409 workspace_busy（再試行可）。
    // 5. その他の Workspace 操作（history 以外）: 使用権を確認。ファイル履歴の巻き戻し（rewind）は開始・終了を記録する。
    @Override
    public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session,
            Map<String, Object> operation) {
        if (ManagedExtensionProtocol.isOperation(operation)) {
            throw new RuntimeBrokerException(400, "runtime_control_operation_invalid",
                    "Extensions require the metadata control route.", false);
        }
        if (managed(session)) {
            Context selected = context(lease, session, false);
            if (external(selected)) {
                requireExternalControl(operation, session);
                // Snapshot settles capture debt on the original holder even after public admission is disabled.
                // 公開の受け入れを無効にした後も、Snapshot は元の保有者に残ったキャプチャの責務を確定する。
                Context original = "snapshot".equals(operation.get("action")) ? selected : context(lease, session, true);
                if ("snapshot".equals(operation.get("action"))) {
                    if (!isHeld(original)) {
                        throw WorkspaceExecutionStore.unavailable();
                    }
                } else {
                    ownership.requireExternalExecution(original.binding());
                    assertHeld(original);
                }
                return delegate.control(lease, session, operation);
            }
            boolean extensionControl = ManagedExtensionExecutionProfile.admits(session.getScope().getCapabilityDigest())
                    && (ManagedMcpProtocol.isOperation(operation) || ManagedHookProtocol.isOperation(operation)
                            || ManagedExtensionCommandProtocol.isOperation(operation));
            if (RuntimeProviderKinds.SSH_PROCESS.equals(selected.runtime().getRequest().getProvisionerKind())
                    && !extensionControl
                    && !Set.of("history", "raw-file-history", "workspace-context").contains(operation.get("kind"))) {
                throw new RuntimeBrokerException(501, "ssh_runtime_control_unsupported",
                        "SSH Runtime supports files and foreground Shell only.", false);
            }
        }
        if (ManagedMcpProtocol.isOperation(operation) || ManagedHookProtocol.isOperation(operation)
                || ManagedExtensionCommandProtocol.isOperation(operation)
                || ManagedShellProtocol.isOperation(operation)
                || ManagedMonitorProtocol.isOperation(operation)
                || ManagedTerminalProtocol.isOperation(operation)) {
            if (!managed(session)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (ManagedExtensionCommandProtocol.isOperation(operation)) {
                ManagedExtensionCommandProtocol.validateSession(session, operation);
            } else if (ManagedHookProtocol.isOperation(operation)) {
                ManagedHookProtocol.validateSession(session, operation);
            } else if (ManagedShellProtocol.isOperation(operation)) {
                ManagedShellProtocol.validateSession(session, operation);
            } else if (ManagedMonitorProtocol.isOperation(operation)) {
                ManagedMonitorProtocol.validateSession(session, operation);
            } else if (ManagedTerminalProtocol.isOperation(operation)) {
                ManagedTerminalProtocol.validateSession(session, operation);
            } else {
                ManagedMcpProtocol.validateSession(session, operation);
            }
            boolean recovery = ManagedMcpProtocol.isRecovery(operation) || ManagedHookProtocol.isRecovery(operation)
                    || ManagedExtensionCommandProtocol.isRecovery(operation)
                    || ManagedShellProtocol.isRecovery(operation)
                    || ManagedMonitorProtocol.isRecovery(operation)
                    || ManagedTerminalProtocol.isRecovery(operation);
            Context context = context(lease, session, !recovery, ManagedHookProtocol.isOperation(operation));
            if (context.runtime().getState() != RuntimeBindingRecord.State.READY
                    && !(recovery && context.runtime().getState() == RuntimeBindingRecord.State.DRAINING)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            if (recovery) {
                if (!isHeld(context)) {
                    throw new RuntimeBrokerException(409, "workspace_busy",
                            "Workspace is not available for this operation.", true);
                }
            } else {
                assertHeld(context);
            }
        } else if (managed(session) && !"history".equals(operation.get("kind"))) {
            Context context = context(lease, session, true);
            assertHeld(context);
            if ("raw-file-history".equals(operation.get("kind")) && "rewind".equals(operation.get("action"))) {
                ownership.beginRewind(context.binding(), context.session());
                return delegate.control(lease, session, operation).thenApply(result -> {
                    ownership.endRewind(context.binding(), context.session());
                    return result;
                });
            }
        }
        return delegate.control(lease, session, operation);
    }

    // 【補足】セッションがワーカーの使用を終える（解放する）処理。
    // 既に RELEASING で使用権も切り離し債務（detachOwed）も無い場合は、ワーカーへの通信を省略して成功とする。
    // それ以外は ワーカーで解放 → Workspace を無効化 → ストレージの使用権を返却 → detachOwed から削除 の順に行う。
    @Override
    public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            return delegate.release(lease, session);
        }
        Context context = context(lease, session, false);
        String detach = detachKey(context);
        // RELEASING fences later claims; an absent holder needs no physical
        // release unless a mount handback left the worker's detach owed.
        // RELEASING は後続の取得を防ぐ。保有者がいなければ、早期マウント返却でワーカーの切り離しが未完了
        // である場合を除き、実体の解放は不要である。
        if (context.session().getState() == RuntimeSessionRecord.State.RELEASING
                && !context.runtime().isDrainRequested()
                && !external(context)
                && !detachOwed.contains(detach)
                && !isHeld(context)) {
            return CompletableFuture.completedFuture(true);
        }
        return delegate.release(lease, session).thenCompose(released -> {
            if (!Boolean.TRUE.equals(released)) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return delegate.activateWorkspace(context.runtime(), context.session(), context.binding(), false);
        })
                .thenApply(ignored -> {
                    releaseMember(context);
                    detachOwed.remove(detach);
                    return true;
                });
    }

    // 【補足】既に退役（停止済み）のワーカーに紐付く使用権を、ワーカーと通信せずに後始末する。
    // ワーカーが本当に止まったことの証拠（DRAINING 状態、または有効な停止受領記録 drainReceipt）がある場合だけ
    // 使用権を解放する。証拠が無いのに解放すると、まだ動いているワーカーとストレージを二重に使ってしまうため。
    @Override
    public CompletionStage<Boolean> releaseRetired(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            return CompletableFuture.completedFuture(true);
        }
        Context context = context(lease, session, false);
        RuntimeBindingRecord binding = external(context) ? context.runtime() : bindings.findById(context.runtime().getBindingId());
        if (external(context)) {
            // A drain that runs without a lifecycle authority cannot force
            // DRAINING: the claim stays LOST, and only the committed receipt
            // proves the stop. Refusing that combination strands the provider
            // worker holding the storage forever, because every retry repeats
            // the same refusal. Admit a receipt-backed LOST as drain-proven.
            // ライフサイクルの権限を持たずに実行する排出処理は、DRAINING を強制できない。処理権は LOST
            // のままで、停止を証明するのはコミット済み受領記録だけである。この組み合わせを拒否すると、
            // 再試行しても同じ拒否になり、ストレージを保持したプロバイダーワーカーが永久に解放されない。
            // そのため受領記録のある LOST を排出済みと認める。
            boolean drainProven = binding.getState() == RuntimeBindingRecord.State.DRAINING
                    || (binding.getState() == RuntimeBindingRecord.State.LOST
                            && binding.getDrainReceipt() != null
                            && binding.getDrainReceipt().matches(binding));
            if (!drainProven) {
                throw WorkspaceExecutionStore.unavailable();
            }
            ownership.releaseStopped(context.binding(), context.session(), binding, bindings);
            detachOwed.remove(detachKey(context));
            return CompletableFuture.completedFuture(true);
        }
        if (binding != null && binding.getState() == RuntimeBindingRecord.State.LOST) {
            // The LOST family owns this holder; its evidence gate is stricter.
            // この保有者は LOST の処理系統が担当し、より厳しい証拠の条件を適用する。
            return CompletableFuture.completedFuture(true);
        }
        boolean proven = binding != null
                && binding.getGeneration() == context.runtime().getGeneration()
                && binding.getState() == RuntimeBindingRecord.State.DRAINING
                && binding.getDrainReceipt() != null
                && binding.getDrainReceipt().matches(binding);
        if (!proven) {
            // Held without proof is a refusal; nothing held is already settled.
            // 保持中で証拠がなければ拒否する。何も保持していなければ確定済みである。
            return CompletableFuture.completedFuture(
                    !isHeld(context));
        }
        releaseMember(context);
        detachOwed.remove(detachKey(context));
        return CompletableFuture.completedFuture(true);
    }

    @Override
    public CompletionStage<Boolean> releaseMount(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            return RuntimeTransport.super.releaseMount(lease, session);
        }
        // Only the execution mount: the Session row stays READY so the
        // recovery fleet can still adopt this identity. The worker keeps the
        // installation a re-drive reuses, so the detach stays owed to the
        // later full release, recorded before the holder clears so that
        // release can never take the absent-holder shortcut past it. A
        // RELEASING Session still holding the mount is one whose physical
        // release has not landed yet (a cleanup release that failed at the
        // worker), so it owes the same detach; one with no holder never
        // installed anything and keeps the shortcut.
        // 解放するのは実行用マウントだけである。Session 行は READY のままとし、復旧担当が同じ識別子を
        // 引き継げるようにする。ワーカーは再試行で再利用するインストール済みの状態を保持するため、
        // 切り離しは後続の完全解放時に行う。保有者を消す前にこの責務を記録し、後から保有者不在の省略経路
        // で見落とさないようにする。RELEASING でなおマウントを保持する Session は、ワーカーでの後処理の
        // 失敗などで実体の解放がまだ反映されていないため、同じ切り離しを要する。
        // 保有者がなく何もインストールしていないものには従来の省略経路を残す。
        Context context = context(lease, session, false);
        if (context.session().getState() == RuntimeSessionRecord.State.READY
                || isHeld(context)) {
            detachOwed.add(detachKey(context));
        }
        if (external(context)) {
            ownership.release(context.binding(), context.session(), context.runtime(), bindings);
        } else {
            ownership.releaseMount(context.binding(), context.session());
        }
        return CompletableFuture.completedFuture(true);
    }

    // 【補足】releaseMount で返したマウント（使用権）を取り戻す。外部 Workspace は検証してから取得し直し、
    // それ以外は保持していなければ取得する。
    @Override
    public CompletionStage<Void> reclaimMount(RuntimeLease lease, RuntimeSession session) {
        if (!managed(session)) {
            return CompletableFuture.completedFuture(null);
        }
        Context context = context(lease, session, false);
        if (external(context)) {
            ownership.requireExternalExecution(context.binding());
            return verifyExternalAcquisition.apply(context.runtime()).thenRun(() -> {
                context(lease, session, true);
                ownership.claim(context.binding(), context.session(), context.runtime(), bindings);
                assertHeld(context);
            });
        }
        if (!isHeld(context)) {
            ownership.claim(context.binding(), context.session());
        }
        return CompletableFuture.completedFuture(null);
    }

    // 【補足】assertHeld（無ければ例外）/ isHeld（真偽値）/ releaseMember（返却）: 使用権の操作を、
    // 外部 Workspace かどうかで ownership の適切なメソッドに振り分ける小さなヘルパー。
    private void assertHeld(Context context) {
        if (external(context)) {
            ownership.assertHeld(context.binding(), context.session(), context.runtime(), bindings);
        } else {
            ownership.assertHeld(context.binding(), context.session());
        }
    }

    private boolean isHeld(Context context) {
        return external(context) ? ownership.isHeld(context.binding(), context.session(), context.runtime(), bindings)
                : ownership.isHeld(context.binding(), context.session());
    }

    private void releaseMember(Context context) {
        if (external(context)) {
            ownership.release(context.binding(), context.session(), context.runtime(), bindings);
        } else {
            ownership.release(context.binding(), context.session());
        }
    }

    private static boolean external(Context context) {
        return WorkspaceExecutionProfile.isExternalWorkspaceRequest(context.runtime().getRequest());
    }

    // 【補足】外部 Workspace（Shell 用でないもの）では、旧プロトコルの基本ファイル操作
    // （read_file / write_file / edit / glob）だけを許可する。
    private static void requireExternalFile(Context context, Map<String, Object> reference) {
        if (external(context)
                && !WorkspaceExecutionProfile.isExternalShellRequest(context.runtime().getRequest())
                && (reference.containsKey("runtimeProtocol")
                || !Set.of("read_file", "write_file", "edit", "glob").contains(reference.get("toolName")))) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】外部 Workspace で許す制御操作を、workspace-context と raw-file-history の bind / prepare / snapshot に限定し、
    // 内容も検証する: prepare の promptId に NUL 文字が無いこと、paths が正規化済みの相対パス（"." 不可）であること、
    // bind の state が決められた 3 つのキーだけを持つこと。不正な入力で外部ワーカーのファイルに触れるのを防ぐ。
    private static void requireExternalControl(Map<String, Object> operation, RuntimeSession session) {
        if (!("workspace-context".equals(operation.get("kind"))
                || "raw-file-history".equals(operation.get("kind"))
                        && Set.of("bind", "prepare", "snapshot").contains(String.valueOf(operation.get("action"))))) {
            throw new RuntimeBrokerException(501, "external_runtime_control_unsupported",
                    "External Workspace control is not qualified.", false);
        }
        ProviderRuntimeProtocol.control(
                operation, session.getHarnessSessionId(), session.getRuntimeSessionId());
        if ("prepare".equals(operation.get("action"))) {
            String prompt = (String) operation.get("promptId");
            if (prompt.indexOf('\0') >= 0) {
                throw WorkspaceExecutionStore.unavailable();
            }
            for (Object value : (List<?>) operation.get("paths")) {
                String path = (String) value;
                try {
                    if (".".equals(path) || !path.equals(WorkspaceRelativePath.normalize(path))) {
                        throw WorkspaceExecutionStore.unavailable();
                    }
                } catch (WorkspaceException invalid) {
                    throw WorkspaceExecutionStore.unavailable();
                }
            }
        }
        if ("bind".equals(operation.get("action")) && operation.get("state") != null
                && (!(operation.get("state") instanceof Map<?, ?> state)
                        || !state.keySet().equals(Set.of("ownerSessionId", "snapshots", "files")))) {
            throw WorkspaceExecutionStore.unavailable();
        }
    }

    // 【補足】detachOwed のキー。バインディング ID・世代・ランタイムセッション ID を NUL 文字（'\0'）で連結する
    // （ID に含まれない文字を区切りにして、連結結果の衝突を防ぐ）。
    private static String detachKey(Context context) {
        return context.runtime().getBindingId() + '\0' + context.session().getRuntimeGeneration()
                + '\0' + context.session().getRuntimeSessionId();
    }

    private Context context(RuntimeLease lease, RuntimeSession session, boolean authorize) {
        return context(lease, session, authorize, false);
    }

    // 【補足】このクラスの安全確認の中心。セッションに対応する Workspace の情報・ランタイムセッション記録・
    // ワーカー割り当て記録を集め、すべてが互いに一致していることを確認して Context として返す。
    // - authorize=true: セッションを今の権限で解決し直す（新しい操作の前）。hook=true ならフック用の解決。
    //   false: 保存済みの情報だけを使う（終了・回収など、権限が既に無くても行う必要がある操作）。
    // - 確認項目: 記録が存在しリースがある、同じ Harness セッション・ターン種別・世代・スコープ、
    //   セッション専用（または共有可能なワーカー）、同じストレージ・tenant・Workspace・Workspace 世代、同じリース。
    // どれか 1 つでも違えば workspace_unavailable。
    private Context context(RuntimeLease lease, RuntimeSession session, boolean authorize, boolean hook) {
        ContextBinding binding;
        if (authorize) {
            var resolved = hook ? resolver.resolveHook(session.getHarnessSessionId(), session.getScope().getLifecycleAuthority())
                    : resolver.resolve(session.getHarnessSessionId(), session.getScope().getLifecycleAuthority());
            if (!WorkspaceRuntimeResolver.matchesRecordedScope(resolved.scope(), session.getScope())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            binding = resolved.binding();
        } else {
            binding = savedBindings.apply(session.getHarnessSessionId());
        }
        RuntimeSessionRecord record = sessions.findById(session.getScope(), session.getRuntimeSessionId());
        RuntimeBindingRecord runtime = record == null ? null : bindings.findById(record.getBindingId());
        if (runtime == null || runtime.getLease() == null
                || !session.getHarnessSessionId().equals(record.getSession().getHarnessSessionId())
                || !session.getTurnKind().equals(record.getSession().getTurnKind())
                || record.getRuntimeGeneration() != runtime.getGeneration()
                || !runtime.getRequest().getScope().equals(session.getScope())
                || !(HarnessOwnership.sharesRuntimeSessions(runtime.getRequest())
                        || session.getHarnessSessionId().equals(runtime.getRequest().getIsolationKey()))
                || !binding.getStorageId().equals(runtime.getRequest().getStorageId())
                || !binding.getTenantId().equals(session.getScope().getTenantId())
                || !binding.getWorkspaceId().equals(session.getScope().getWorkspaceId())
                || !Long.toString(binding.getWorkspaceGeneration()).equals(
                        session.getScope().getWorkspaceGeneration())
                || !sameLease(lease, runtime.getLease())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        if (WorkspaceExecutionProfile.isExternalWorkspaceRequest(runtime.getRequest())) {
            // Repository identity excludes transient lifecycle authority; preserve only the caller's
            // already matched scope so SQL can revalidate its live lifecycle claim.
            // リポジトリの識別情報には一時的なライフサイクル権限を含めない。呼び出し元ですでに一致を確認
            // した範囲だけを保持し、現在のライフサイクル処理権を SQL が再検証できるようにする。
            record = new RuntimeSessionRecord(session, record.getBindingId(), record.getRuntimeGeneration(),
                    record.getState(), record.getVersion(), record.getLastActiveAt());
        }
        return new Context(binding, record, runtime);
    }

    // 【補足】このセッションが Workspace 実行（管理されたストレージ上での実行）用か。
    private static boolean managed(RuntimeSession session) {
        return WorkspaceExecutionProfile.admitsCapabilityDigest(session.getScope().getCapabilityDigest());
    }

    private static boolean sameLease(RuntimeLease left, RuntimeLease right) {
        return left.getRuntimeInstanceId().equals(right.getRuntimeInstanceId())
                && left.getEndpoint().equals(right.getEndpoint())
                && left.getToken().equals(right.getToken())
                && left.getLeaseId().equals(right.getLeaseId()) && left.getEpoch() == right.getEpoch();
    }

    // 【補足】確認済みの 3 点セット: binding = Workspace とストレージの対応、session = ランタイムセッションの記録、
    // runtime = ワーカー割り当て（バインディング）の記録。
    private record Context(ContextBinding binding, RuntimeSessionRecord session, RuntimeBindingRecord runtime) {
    }
}
