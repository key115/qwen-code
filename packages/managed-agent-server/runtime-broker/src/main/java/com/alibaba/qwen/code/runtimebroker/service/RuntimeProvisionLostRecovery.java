package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.BindingContext;

import java.time.Clock;
import java.time.Duration;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.failed;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unavailable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unwrap;

/**
 * The lost-binding recovery arm of provisioning: the single-flighted
 * reclaim, the bounded drain passes and the recovery-claim renewal. Split
 * out of RuntimeBindingProvisioning verbatim; the claim fencing, pass budget
 * and refusal codes are the ones provisioning ran inline.
 *
 * プロビジョニングのうち、失われたバインディングの回復を担う。回収の同時実行を一つに制限し、
 * 回数を制限したドレインの走査と回復用の操作権の更新を行う。RuntimeBindingProvisioning
 * からそのまま切り出したもので、操作権のフェンシング、走査回数の上限、拒否コードは元のインライン
 * 処理と同じである。
 */
final class RuntimeProvisionLostRecovery {
    private final RuntimeBindingProvisioning provisioning;
    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeBindingRepository bindingRepository;
    private final RuntimeSessionRepository sessionRepository;
    private final ToolExecutionRepository executionRepository;
    private final RuntimeProvisioner provisioner;
    private final String brokerOwnerId;
    private final Duration operationLeaseDuration;
    private final Clock clock;

    RuntimeProvisionLostRecovery(RuntimeBindingProvisioning provisioning,
            RuntimeBindingRegistry bindingRegistry, RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository, ToolExecutionRepository executionRepository,
            RuntimeProvisioner provisioner, String brokerOwnerId, Duration operationLeaseDuration, Clock clock) {
        this.provisioning = provisioning;
        this.bindingRegistry = bindingRegistry;
        this.bindingRepository = bindingRepository;
        this.sessionRepository = sessionRepository;
        this.executionRepository = executionRepository;
        this.provisioner = provisioner;
        this.brokerOwnerId = brokerOwnerId;
        this.operationLeaseDuration = operationLeaseDuration;
        this.clock = clock;
    }

    // A reclaim drains at most this many bounded 100-row passes per call;
    // a larger generation answers runtime_broker_runtime_lost and the next
    // reclaim resumes where this one stopped.
    // 1 回の回収呼び出しで実行するのは、1 回最大 100 行の走査をここで定めた回数までとする。
    // それより大きな世代には runtime_broker_runtime_lost を返し、次の回収が今回の中断地点から再開
    // する。
    private static final int MAX_RECOVERY_PASSES = 16;

    void requireRecoveryAdmission(RuntimeBindingRecord claimed) {
        // Tool admission and recovery share the binding CAS. Fence new Tools,
        // then check for an execution admitted before the fence took effect.
        // ツールの受付と回復は同じバインディングの CAS を使う。新しいツールをフェンスしてから、
        // フェンスが有効になる前に受け付けた実行がないか確認する。
        RuntimeBindingRecord fenced = bindingRepository.compareAndSet(claimed,
                claimed.withState(RuntimeBindingRecord.State.RECOVERY_BLOCKED,
                        claimed.getLease(), clock.instant()));
        if (fenced != null) {
            if (!executionRepository.hasActiveByBinding(fenced.getBindingId(), fenced.getGeneration())) {
                return;
            }
            restoreFence(claimed);
        }
        throw conflict("runtime_broker_recovery_blocked", "Recovery admission is unsettled");
    }

    /**
     * Undo the fence this recovery attempt itself wrote, when the observation
     * produced no verdict. Only a claim that was READY before the fence is
     * restored: a RECOVERY_BLOCKED claim was already blocked by another actor
     * or verdict, so its fence stays. Claim renewals between steps rewrite the
     * row version, so the latest row is always re-read before the CAS; a lost
     * CAS means another writer took the row over and the caller answers from
     * that state.
     *
     * 観測で結論が出なかった場合、今回の回復試行が自ら設定したフェンスを取り消す。フェンス前に
     * READY だった操作権だけを復元する。RECOVERY_BLOCKED だったものは別の主体や判定によってすでに
     * ブロックされていたので、そのフェンスを維持する。段階の間で操作権を更新すると行バージョンが
     * 変わるため、CAS 前には必ず最新行を再読する。CAS に失敗すれば別の書き込み元が行を引き継いだこと
     * を意味し、呼び出し側はその状態から応答する。
     */
    RuntimeBindingRecord restoreFence(RuntimeBindingRecord claimed) {
        String bindingId = claimed.getBindingId();
        RuntimeBindingRecord latest = bindingRepository.findById(bindingId);
        if (claimed.getState() != RuntimeBindingRecord.State.READY
                || latest == null
                || latest.getState() != RuntimeBindingRecord.State.RECOVERY_BLOCKED
                || !brokerOwnerId.equals(latest.getOperationOwner())
                || latest.getOperationGeneration() != claimed.getOperationGeneration()) {
            return latest;
        }
        RuntimeBindingRecord restored = bindingRepository.compareAndSet(latest,
                latest.withState(RuntimeBindingRecord.State.READY,
                        latest.getLease(), clock.instant()));
        return restored != null ? restored : bindingRepository.findById(bindingId);
    }

    /**
     * Lost executions can be terminated by journal-loss evidence; releasing
     * their Sessions and placement additionally requires writer-stop proof.
     * Reclamation
     * is single-flighted with reconciliation on the same binding key; the
     * reconciliation loop calls the inner body directly because it already
     * holds that key.
     *
     * 失われた実行はジャーナル消失の証拠で終了できるが、セッションと配置先の解放には書き込み元の停止
     * の証拠も必要である。同じバインディングキーの回収と照合は同時に一つだけを実行する。
     * 照合ループはすでにキーを保持しているため、内部処理を直接呼び出す。
     */
    CompletionStage<BindingContext> reclaimLostBinding(
            RuntimeBindingRecord record, RuntimeProvisionRequest request) {
        CompletableFuture<BindingContext> created = new CompletableFuture<>();
        CompletableFuture<BindingContext> existing =
                bindingRegistry.reserveBinding(record.getBindingId(), created);
        if (existing != null) {
            return existing;
        }
        safeStage(() -> reclaimLostBindingNow(record, request)).whenComplete(
                (context, error) -> {
                    bindingRegistry.finishBindingOperation(record.getBindingId(), created);
                    if (error == null) {
                        created.complete(context);
                    } else {
                        created.completeExceptionally(unwrap(error));
                    }
                });
        return created;
    }

    CompletionStage<BindingContext> reclaimLostBindingNow(
            RuntimeBindingRecord record, RuntimeProvisionRequest request) {
        RuntimeBindingRecord claimed = bindingRepository.claimOperation(
                record.getBindingId(), brokerOwnerId, operationLeaseDuration);
        if (claimed == null || claimed.getState() != RuntimeBindingRecord.State.LOST) {
            if (claimed != null) {
                bindingRegistry.releaseOperationQuietly(claimed.getBindingId(), claimed.getOperationGeneration());
            }
            return failed(unavailable("runtime_binding_unavailable", "Runtime binding is not available"));
        }
        return cleanupLost(claimed).whenComplete((ignored, error) -> bindingRegistry.releaseOperationQuietly(
                claimed.getBindingId(), claimed.getOperationGeneration())).thenCompose(recovered -> {
                    if (recovered.getState() != RuntimeBindingRecord.State.RELEASED) {
                        return failed(unavailable("runtime_broker_runtime_lost",
                                "Runtime is lost; recovery requires complete evidence and cleanup"));
                    }
                    bindingRegistry.forgetBinding(recovered.getBindingId());
                    return provisioning.ensureBinding(request);
                });
    }

    CompletionStage<RuntimeBindingRecord> cleanupLost(RuntimeBindingRecord claimed) {
        return safeStage(() -> {
            RuntimeBindingRecord recovered = recoverLostDrained(claimed,
                    false);
            if (recovered.getState() == RuntimeBindingRecord.State.RELEASED) {
                return CompletableFuture.completedFuture(recovered);
            }
            CompletionStage<RuntimeObservation> observation = recovered.hasStoppedWriters()
                    ? CompletableFuture.completedFuture(null)
                    : provisioning.renewingStepOrNull(claimed, () -> {
                        // The claim may already be partly spent (e.g. the
                        // reconcile loop's last renewal tick), so stretch it
                        // before the provisioner call; a lapsed claim fails
                        // the renew below instead.
                        // 操作権の有効時間は一部経過している場合がある（たとえば照合ループの最後の定期更新で延長
                        // された場合）。プロビジョナーを呼ぶ前に期間を延長する。すでに失効していれば、下の更新が
                        // 失敗する。
                        renewRecoveryClaim(claimed);
                        return provisioner.reconcile(recovered.getRequest(),
                                recovered.getProvisionSeed(), recovered.getResourceHandle(), recovered.getLease());
                    });
            return observation.thenCompose(observed -> {
                // Renew, never just re-read: the provisioner call above may
                // have run for most of the lease, and the guarded writes below
                // need the post-renewal snapshot to CAS deterministically.
                // 単に読み直すのではなく更新する。上のプロビジョナー呼び出しがリース期間の大半を使った可能性
                // があり、下の保護された書き込みで確実に CAS を行うには更新後のスナップショットが必要で
                // ある。
                RuntimeBindingRecord latest = renewRecoveryClaim(claimed);
                if (observed != null && observed.getOutcome() == RuntimeObservation.Outcome.NOT_FOUND
                        && observed.getLossEvidence() != null) {
                    latest = bindingRepository.compareAndSet(latest, latest.withRecoveryEvidence(
                            observed.getLossEvidence(), observed.getStopEvidence(), clock.instant()));
                }
                if (latest == null) {
                    return failed(unavailable("runtime_provision_fenced", "Runtime recovery claim expired"));
                }
                RuntimeBindingRecord terminalized = recoverLostDrained(
                        claimed, false);
                if (terminalized.getState() == RuntimeBindingRecord.State.RELEASED
                        || !terminalized.hasStoppedWriters()
                        || executionRepository.hasActiveByBinding(terminalized.getBindingId(),
                                terminalized.getGeneration())) {
                    return CompletableFuture.completedFuture(terminalized);
                }
                // Renew between the transaction above and the destructive
                // step, and hand the provisioner the renewed record: its
                // version is what the stores match the cleanup against.
                // 上のトランザクションとリソースを削除する段階の間で操作権を更新し、その記録をプロビジョナー
                // に渡す。ストアは後始末の対象をこのバージョンと照合する。
                RuntimeBindingRecord refreshed = renewRecoveryClaim(claimed);
                return provisioning.renewingStep(claimed,
                        () -> provisioner.recoverResources(refreshed))
                        .thenApply(ignored -> recoverLostDrained(claimed,
                                true));
            });
        });
    }

    /**
     * Drives the bounded recovery passes until the LOST generation drains.
     * Each pass abandons at most 100 executions and releases at most 100
     * sessions in one transaction, so a single pass strands a larger
     * generation as still-LOST; the loop renews the claim between passes and
     * stops when nothing active remains or a pass could no longer make
     * progress, leaving the rest to the reclaim's next phase.
     *
     * LOST の世代のドレインが完了するまで、上限付きの回復走査を行う。各走査は 1 トランザクションで
     * 最大 100 件の実行を放棄し、最大 100 件のセッションを解放するため、大きな世代は 1 回だけでは
     * LOST のまま残る。ループは走査の合間に操作権を更新し、アクティブなものがなくなるか、1
     * 回の走査で進捗がなくなれば停止する。残りは回収の次の段階に委ねる。
     */
    RuntimeBindingRecord recoverLostDrained(
            RuntimeBindingRecord claimed, boolean finish) {
        // The measured baseline lets the stall check fire on the first pass;
        // the budget bounds the whole loop so a caller never waits out an
        // arbitrarily large drain — the next reclaim resumes where this one
        // stopped.
        // 開始時の値を測っておくと、最初の走査から進捗の停滞を検出できる。ループ全体に上限を設け、
        // 呼び出し側が任意の規模のドレインを待ち続けないようにする。次の回収は今回の中断地点から再開
        // する。
        long sessionsBefore = sessionRepository.countActiveByBinding(
                claimed.getBindingId(), claimed.getGeneration());
        RuntimeBindingRecord latest = claimed;
        for (int pass = 0; pass < MAX_RECOVERY_PASSES; pass++) {
            RuntimeBindingRecord renewed = renewRecoveryClaim(claimed);
            RuntimeBindingRecord next = finish
                    ? bindingRepository.finishLostRecovery(sessionRepository,
                            executionRepository, renewed)
                    : bindingRepository.recoverLost(sessionRepository,
                            executionRepository, renewed);
            if (next == null) {
                throw unavailable("runtime_provision_fenced",
                        "Runtime recovery claim expired");
            }
            latest = next;
            if (next.getState() != RuntimeBindingRecord.State.LOST) {
                return next;
            }
            if (next.getLossEvidence() == null) {
                // Without loss evidence a pass changes nothing at all; the
                // reclaim's observation phase gathers it next.
                // 消失の証拠がなければ、この走査は何も変更しない。続く回収の観測段階が証拠を収集する。
                return next;
            }
            long activeSessions = sessionRepository.countActiveByBinding(
                    next.getBindingId(), next.getGeneration());
            boolean executionsActive = executionRepository.hasActiveByBinding(
                    next.getBindingId(), next.getGeneration());
            if (activeSessions == 0 && !executionsActive) {
                return next;
            }
            // Abandoning executions is progress on its own; sessions only
            // drain once no active executions remain, so a stalled session
            // count ends the loop only when executions are already gone.
            // 実行を放棄すること自体が進捗である。セッションのドレインが進むのはアクティブな実行がなくな
            // ってからなので、セッション数に変化がなくても、ループを終了するのは実行がすでになくなった場合
            // だけである。
            if (!executionsActive && activeSessions >= sessionsBefore) {
                return next;
            }
            sessionsBefore = activeSessions;
        }
        return latest;
    }

    /**
     * Renews the caller's own recovery claim and returns the fresh record,
     * which the following guarded write must use as its expected snapshot.
     * Throws the fencing error when the claim genuinely expired or changed
     * hands.
     *
     * 呼び出し側自身の回復用操作権を更新し、新しい記録を返す。次の保護された書き込みではこれを期待値
     * のスナップショットとして使う。操作権が本当に失効したか所有者が変わっていれば、
     * フェンシングエラーを送出する。
     */
    RuntimeBindingRecord renewRecoveryClaim(RuntimeBindingRecord claimed) {
        RuntimeBindingRecord renewed = bindingRepository.renewOperation(
                claimed.getBindingId(), brokerOwnerId,
                claimed.getOperationGeneration(), operationLeaseDuration);
        if (renewed == null) {
            throw unavailable("runtime_provision_fenced", "Runtime recovery claim expired");
        }
        return renewed;
    }
}
