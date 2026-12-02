package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.externalShellNoStartAnswer;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.failed;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.isPublicationV3;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.isV3Family;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.sshNoStartReceipt;

/**
 * The persisted-Tool acknowledgement the drain and the dispatch share, split out
 * of the dispatcher along the acknowledgement seam. Each lane proves its own
 * result shape first, then the Session owner, before the worker is asked to
 * release anything: an unproven result must keep the close refusing rather than
 * acknowledging bytes the control plane cannot show.
 *
 * ドレインとディスパッチで共有する、永続化したツール結果の受領確認。ディスパッチャーから受領確認
 * 処理として切り出した。ワーカーに解放を要求する前に、各経路でまず自身の結果形式を検証し、
 * 次にセッションの所有者を確かめる。結果を証明できなければクローズの拒否を維持し、
 * コントロールプレーンが提示できないバイト列を確認済みにはしない。
 */
final class RuntimeToolAcknowledgements {
    private final RuntimeSessionRepository sessionRepository;
    private final RuntimeTransport transport;

    RuntimeToolAcknowledgements(RuntimeSessionRepository sessionRepository,
            RuntimeTransport transport) {
        this.sessionRepository = sessionRepository;
        this.transport = transport;
    }

    CompletionStage<Void> acknowledgePersistedTools(RuntimeBindingRecord binding, ToolExecutionRecord execution) {
        boolean external = WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest());
        // The Shell placement drains two shapes: its publication-v3 Shell
        // result, and the no-start answer a v2 Shell call settles with. A
        // deferred file Tool on the same placement publishes nothing, so it
        // drains through the file arm like any other external file result.
        // Shell の配置先では、publication-v3 の Shell 結果と、v2 の Shell 呼び出しが未起動として確定する
        // 応答の 2 形式をドレインする。同じ配置先の遅延実行のファイルツールは何も公開しないため、
        // 他の外部ファイル結果と同様にファイル用の分岐でドレインする。
        boolean externalShell = WorkspaceExecutionProfile.isExternalShellRequest(binding.getRequest())
                && (isPublicationV3(execution.getReference())
                        || externalShellNoStartAnswer(execution.getResult()));
        if (external && !externalShell && (!execution.isSettled() || execution.getResult() == null
                || execution.getResult().containsKey("capture")
                || !execution.getReference().keySet().equals(
                        Set.of("sessionId", "promptId", "callId", "argsDigest", "dispatchMode"))
                || !"deferred".equals(execution.getReference().get("dispatchMode")))) {
            return failed(conflict("workspace_close_identity_unverified", "External drain requires settled file Tool v2 results"));
        }
        if (externalShell && (!execution.isSettled() || execution.getResult() == null)) {
            return failed(conflict("workspace_close_identity_unverified",
                    "External Shell drain requires a settled Tool v3 result"));
        }
        if ((!RuntimeProviderKinds.SSH_PROCESS.equals(binding.getRequest().getProvisionerKind())
                        && !RuntimeToolMeasurements.selected(execution.getReference()) && !external)
                || !execution.isSettled() || execution.getResult() == null
                || ProviderRuntimeProtocol.isReference(execution.getReference())) {
            return CompletableFuture.completedFuture(null);
        }
        Map<String, Object> noStart = sshNoStartReceipt(binding, execution);
        if (noStart == null && (execution.getResult().containsKey("capture")
                || isV3Family(execution.getReference()))) {
            return CompletableFuture.completedFuture(null);
        }
        RuntimeSessionRecord session = sessionRepository.findById(binding.getRequest().getScope(),
                execution.getRuntimeSessionId());
        if (binding.getLease() == null || session == null || !execution.belongsTo(session)
                || !binding.getBindingId().equals(execution.getBindingId())
                || binding.getGeneration() != execution.getRuntimeGeneration()
                || !binding.getRequest().getScope().equals(session.getSession().getScope())
                // Shared workspace bindings carry no session isolation key; ownership
                // there rests on belongsTo + bindingId + generation + scope above, the
                // same shape acquireRecovery uses (#16023 R1-25).
                // 共有 Workspace バインディングにはセッション単位の分離キーがない。所有関係は上の
                // belongsTo、bindingId、generation、scope の組み合わせで確認する。acquireRecovery が使うのと
                // 同じ形である（#16023 R1-25）。
                || !com.alibaba.qwen.code.runtimebroker.HarnessOwnership.sharesRuntimeSessions(binding.getRequest())
                        && !execution.getHarnessSessionId().equals(binding.getRequest().getIsolationKey())) {
            return failed(conflict("workspace_close_identity_unverified", "Persisted Tool ownership conflicts"));
        }
        if (noStart != null) {
            CompletionStage<Map<String, Object>> acknowledgement = isPublicationV3(execution.getReference())
                    ? transport.acknowledgeV3(binding.getLease(), session.getSession(), execution.getReference(), noStart)
                    : transport.acknowledge(binding.getLease(), session.getSession(), execution.getReference(), noStart);
            return acknowledgement.thenAccept(answer -> {
                if (answer == null || !Set.of("settled", "unknown").contains(answer.get("state"))) {
                    throw conflict("runtime_execution_conflict", "Original Runtime did not confirm the no-start acknowledgement");
                }
            });
        }
        var original = session.getSession();
        var authority = binding.getRequest().getScope().getLifecycleAuthority();
        if (external && authority != null) {
            original = new RuntimeSession(original.getHarnessSessionId(), original.getRuntimeSessionId(),
                    original.getTurnKind(), original.getScope().withLifecycleAuthority(authority));
        }
        return RuntimeToolMeasurements.selected(
                        execution.getReference())
                ? transport.acknowledgeV4(
                        binding.getLease(),
                        original,
                        execution.getReference(),
                        execution.getResult(),
                        null)
                : transport.acknowledgeV2(binding.getLease(), original, execution.getReference());
    }
}
