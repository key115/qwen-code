package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;

import java.time.Clock;
import java.time.Duration;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.renewalDelayMillis;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.unavailable;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.verifyDrainReceiptIdentity;

/**
 * Renews one binding operation claim while a provision or drain leg is in
 * flight, and settles stopped Sessions under the persisted drain receipt.
 *
 * プロビジョニングまたはドレインの各処理が進行する間、一つのバインディングの操作権を更新する。
 * 停止済みのセッションは、永続化したドレイン受領記録に基づいて確定する。
 */
final class BindingRenewal implements AutoCloseable {
    // A monitor here would pin a virtual-thread carrier whenever a
    // guarded repository call blocks on the database (JDK 21);
    // the lock parks without pinning instead.
    // JDK 21 では、ここでモニターを使うと、保護対象のリポジトリ呼び出しがデータベースを待つたびに仮想
    // スレッドのキャリアが固定される。ロックならキャリアを固定せずに待機できる。
    private final ReentrantLock monitor = new ReentrantLock();
    private final AtomicReference<RuntimeBindingRecord> current;
    private final AtomicBoolean valid = new AtomicBoolean(true);
    private final AtomicBoolean stopped = new AtomicBoolean();
    // A drain claimed from a LOST binding stays LOST until its stop proof
    // commits, so that state is this claim's legitimate resting point —
    // not a rival's. The stop proof, not a DRAINING transition, is what
    // licenses the close.
    // LOST のバインディングで取得したドレインの操作権では、停止の証拠をコミットするまで状態は LOST
    // のままである。ここでの LOST は競合相手によるものではなく、この操作権で正当に維持する状態である。
    // クローズを許す根拠は DRAINING への遷移ではなく、停止の証拠である。
    private final boolean lostClaim;
    private final RuntimeBindingRepository bindingRepository;
    private final ToolExecutionRepository executionRepository;
    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeSessionRelease sessionRelease;
    private final String brokerOwnerId;
    private final Duration operationLeaseDuration;
    private final Clock clock;
    private final AtomicBoolean closed;
    private final ScheduledExecutorService renewalScheduler;
    private ScheduledFuture<?> task;

    BindingRenewal(RuntimeBindingRecord claimed,
            RuntimeBindingRepository bindingRepository,
            ToolExecutionRepository executionRepository,
            RuntimeBindingRegistry bindingRegistry,
            RuntimeSessionRelease sessionRelease,
            String brokerOwnerId,
            Duration operationLeaseDuration,
            Clock clock,
            AtomicBoolean closed,
            ScheduledExecutorService renewalScheduler) {
        this.current = new AtomicReference<>(claimed);
        this.lostClaim = claimed.getState() == RuntimeBindingRecord.State.LOST;
        this.bindingRepository = bindingRepository;
        this.executionRepository = executionRepository;
        this.bindingRegistry = bindingRegistry;
        this.sessionRelease = sessionRelease;
        this.brokerOwnerId = brokerOwnerId;
        this.operationLeaseDuration = operationLeaseDuration;
        this.clock = clock;
        this.closed = closed;
        this.renewalScheduler = renewalScheduler;
    }

    void start() {
        monitor.lock();
        try {
            long delay = renewalDelayMillis(operationLeaseDuration);
            task = renewalScheduler.scheduleWithFixedDelay(this::renew,
                    delay, delay, TimeUnit.MILLISECONDS);
        } finally {
            monitor.unlock();
        }
    }

    /** The latest renewed claim, read without the monitor as the drain leg does. （ドレイン処理と同様、モニターを取らずに直近の更新済み操作権を読む。） */
    RuntimeBindingRecord currentRecord() {
        return current.get();
    }

    RuntimeBindingRecord stopAndGet() {
        monitor.lock();
        try {
            closeLocked();
            return !closed.get() && valid.get() ? current.get() : null;
        } finally {
            monitor.unlock();
        }
    }

    void persistDrainReceipt(RuntimeDrainReceipt receipt) {
        persistDrainReceipt(receipt, null);
    }

    void persistDrainReceipt(RuntimeDrainReceipt receipt, RuntimeLifecycleAuthority authority) {
        monitor.lock();
        try {
            var expected = requireDrainClaim(authority != null);
            verifyDrainReceiptIdentity(expected, receipt);
            var replacement = expected.withDrainReceipt(receipt);
            if (authority != null) {
                replacement = replacement.withLifecycleAuthority(authority)
                        .withState(RuntimeBindingRecord.State.DRAINING, expected.getLease(), clock.instant());
            }
            var updated = bindingRepository.compareAndSet(expected, replacement);
            if (updated == null) {
                valid.set(false);
                closeLocked();
                throw unavailable("runtime_close_claim_pending", "Original stop receipt was fenced");
            }
            current.set(updated);
        } finally {
            monitor.unlock();
        }
    }

    boolean releaseStoppedSession(RuntimeSessionRecord record) {
        return releaseStoppedSession(record, null);
    }

    boolean releaseStoppedSession(RuntimeSessionRecord record, RuntimeLifecycleAuthority authority) {
        monitor.lock();
        try {
            var binding = requireDrainClaim();
            var receipt = binding.getDrainReceipt();
            if (receipt == null) {
                return false;
            }
            if (!receipt.matches(binding) || !binding.getBindingId().equals(record.getBindingId())
                    || binding.getGeneration() != record.getRuntimeGeneration()) {
                throw conflict("workspace_close_identity_unverified", "Stopped Session identity differs");
            }
            if (executionRepository.hasActiveByBinding(binding.getBindingId(), binding.getGeneration())) {
                throw conflict("workspace_close_execution_unsettled", "Original resources are unsettled");
            }
            var authorized = authority == null ? binding : binding.withLifecycleAuthority(authority);
            sessionRelease.finishSessionRelease(sessionRelease.transitionSessionToReleasing(
                    new SessionContext(record.getSession(), authorized, binding.getLease())), authorized);
            bindingRegistry.removeSession(record.getRuntimeSessionId());
            return true;
        } finally {
            monitor.unlock();
        }
    }

    RuntimeBindingRecord requireDrainClaim() {
        return requireDrainClaim(false);
    }

    RuntimeBindingRecord requireDrainClaim(boolean stoppedRecovery) {
        var binding = current.get();
        if (closed.get() || stopped.get() || !valid.get()
                || !brokerOwnerId.equals(binding.getOperationOwner())
                || !binding.isDrainRequested()
                || !RuntimeBrokerSupport.isDrainClaimStateValid(binding, stoppedRecovery, lostClaim)
                || binding.getOperationLeaseUntil() == null
                || !binding.getOperationLeaseUntil().isAfter(clock.instant())) {
            throw unavailable("runtime_close_claim_pending", "Original drain claim expired");
        }
        return binding;
    }

    boolean persistResourceHandle(
            RuntimeResourceHandle handle) {
        monitor.lock();
        try {
            if (closed.get() || stopped.get() || !valid.get()) {
                return false;
            }
            RuntimeBindingRecord expected = current.get();
            RuntimeBindingRecord updated = bindingRepository.compareAndSet(
                    expected, expected.withResourceHandle(handle,
                            clock.instant()));
            if (updated == null) {
                valid.set(false);
                closeLocked();
                return false;
            }
            current.set(updated);
            return true;
        } finally {
            monitor.unlock();
        }
    }

    private void renew() {
        monitor.lock();
        try {
            // stopped is per-instance: cancel(false) cannot retract a
            // tick already waiting on this monitor, so once close() ran
            // the tick must return here rather than renew a claim its
            // owner has started renewing inline. The window is staged
            // and pinned for the provision-path shape, where
            // persistResourceHandle can hold this monitor while a tick
            // queues behind it
            // (DurableRuntimeRecoveryTest.stoppedFlagRetractsATickQueuedBehindClose);
            // the LOST-branch shape has no third monitor holder, so
            // there it remains a timing-only guarantee.
            // stopped はインスタンスごとのフラグである。cancel(false) ではすでにこのモニターを待っている
            // 定期処理を取り消せないため、close() の実行後にその処理がここに来たら終了する。
            // 所有者が自ら更新を始めた操作権を重ねて更新してはならない。プロビジョニング経路では
            // persistResourceHandle がモニターを保持している間に定期処理をその後ろで待機させ、
            // このタイミングを再現して検証している
            // （DurableRuntimeRecoveryTest.stoppedFlagRetractsATickQueuedBehindClose）。LOST の分岐には
            // モニターを取る第三者がおらず、この順序を実際に観測できるかはタイミング次第である。
            if (stopped.get() || closed.get()) {
                closeLocked();
                return;
            }
            RuntimeBindingRecord expected = current.get();
            try {
                RuntimeBindingRecord renewed =
                        bindingRepository.renewOperation(
                                expected.getBindingId(), brokerOwnerId,
                                expected.getOperationGeneration(),
                                operationLeaseDuration);
                if (renewed == null) {
                    valid.set(false);
                    closeLocked();
                } else {
                    current.set(renewed);
                }
            } catch (RuntimeException exception) {
                valid.set(false);
                closeLocked();
            }
        } finally {
            monitor.unlock();
        }
    }

    @Override
    public void close() {
        monitor.lock();
        try {
            closeLocked();
        } finally {
            monitor.unlock();
        }
    }

    private void closeLocked() {
        stopped.set(true);
        if (task != null) {
            task.cancel(false);
        }
    }
}
