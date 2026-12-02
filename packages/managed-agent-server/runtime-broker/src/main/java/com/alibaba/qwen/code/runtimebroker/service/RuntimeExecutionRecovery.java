package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHoldFamily;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiFunction;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.failed;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.invalid;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.mapFailure;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.notFound;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.referenceString;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireOpen;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;

final class RuntimeExecutionRecovery {
    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeExecutionState executionState;
    private final ToolExecutionRepository executionRepository;
    private final RuntimeSessionRepository sessionRepository;
    private final RuntimeTransport transport;
    private final RuntimeExecutionReconciler executionReconciler;
    private final AtomicBoolean closed;
    private volatile BiFunction<String, String, CompletionStage<SessionContext>> adoptedSessions;

    RuntimeExecutionRecovery(RuntimeBindingRegistry bindingRegistry,
            RuntimeExecutionState executionState,
            ToolExecutionRepository executionRepository,
            RuntimeSessionRepository sessionRepository,
            RuntimeTransport transport,
            RuntimeExecutionReconciler executionReconciler,
            AtomicBoolean closed) {
        this.bindingRegistry = bindingRegistry;
        this.executionState = executionState;
        this.executionRepository = executionRepository;
        this.sessionRepository = sessionRepository;
        this.transport = transport;
        this.executionReconciler = executionReconciler;
        this.closed = closed;
        this.adoptedSessions = bindingRegistry::requireReadySession;
    }

    void setAdoptedSessionLookup(
            BiFunction<String, String, CompletionStage<SessionContext>> lookup) {
        this.adoptedSessions = lookup;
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
    CompletionStage<ToolExecutionRecord> observeBackgroundProcess(
            String harnessSessionId, String runtimeSessionId,
            String executionCallId) {
        requireOpen(closed);
        String invocationId = BrokerValues.requireId(executionCallId,
                "executionCallId");
        return adoptedSessions.apply(harnessSessionId, runtimeSessionId)
                .thenCompose(context -> {
                    ToolExecutionRecord invocation = executionState.requireExecution(context, invocationId);
                    ToolExecutionRecord process = executionState.requireExecution(context, invocationId + ":process");
                    return observeProcessRow(context, invocation, process);
                });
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
    CompletionStage<ToolExecutionRecord> stopBackgroundProcess(
            String tenantId, String harnessSessionId,
            String executionCallId) {
        requireOpen(closed);
        String invocationId = BrokerValues.requireId(executionCallId,
                "executionCallId");
        ToolExecutionRecord row = executionRepository.findByExecutionCallId(
                invocationId + ":process");
        if (row == null || !row.getHarnessSessionId().equals(harnessSessionId)) {
            return failed(notFound("runtime_execution_not_found",
                    "The background process was not found"));
        }
        // Tenant-scoped read-only pre-check before any adoption side effect.
        // Adoption resolves the tenant from harnessSessionId (not the caller's)
        // and may recover a binding and send control RPCs that settle rows, so
        // a mismatched caller tenant must 404 here with zero side effects —
        // the raw registry lookup this replaces was a read-only map check.
        // 引き継ぎに伴う状態変更より先に、テナントのスコープを読み取り専用で確認する。
        // 引き継ぎ先のテナントは呼び出し元の申告でなく harnessSessionId から決まる。
        // 引き継ぎにはバインディングの復旧や、行を確定させる制御 RPC が伴うことがあるため、呼び出し元の
        // テナントが一致しない場合はここで 404 を返し、副作用を一切起こさない。従来のレジストリの直接
        // 照会はマップを読むだけだった。
        if (sessionRepository.findHistorical(
                tenantId, harnessSessionId, row.getRuntimeSessionId()) == null) {
            return failed(notFound("runtime_execution_not_found",
                    "The background process was not found"));
        }
        // Adopt the durable Session like observeBackgroundProcess does: a
        // cancel can land on a Broker that restarted (or a replica) and has
        // no in-memory registry entry yet, and the raw registry would 404.
        // observeBackgroundProcess と同じように、永続化したセッションを引き継ぐ。再起動後の Broker
        // や別のレプリカにキャンセルが届いた時点では、プロセス内のレジストリにまだ記録がなく、
        // そのまま検索すれば 404 になる。
        return adoptedSessions.apply(harnessSessionId, row.getRuntimeSessionId())
                .thenCompose(context -> {
                    if (!context.session().getScope().getTenantId()
                            .equals(tenantId)) {
                        throw notFound("runtime_execution_not_found",
                                "The background process was not found");
                    }
                    ToolExecutionRecord invocation = executionState.requireExecution(context,
                            invocationId);
                    ToolExecutionRecord process = executionState.requireExecution(context,
                            row.getExecutionCallId());
                    return observeScannedProcessRow(context, invocation,
                            process)
                            .thenCompose(current -> current.isTerminal()
                                    ? CompletableFuture.completedFuture(
                                            current)
                                    : controlProcessRow(context, invocation,
                                            current, stopKind(current),
                                            false))
                            .thenCompose(current -> current.isTerminal()
                                    ? CompletableFuture.completedFuture(
                                            current)
                                    : observeScannedProcessRow(context,
                                            invocation, current));
                });
    }

    CompletionStage<SessionContext> scanExecutions(SessionContext context,
            RuntimeSessionRecord session, String afterExecutionCallId) {
        requireOpen(closed);
        List<ToolExecutionRecord> batch = executionRepository.findUnsettled(
                session, afterExecutionCallId, 100);
        CompletionStage<Void> scanned = CompletableFuture.completedFuture(null);
        for (ToolExecutionRecord candidate : batch) {
            // A timed-out lookup completes on the JVM's timeout thread;
            // the next repository read must not block that thread.
            // 照会のタイムアウトは JVM のタイムアウト処理スレッド上で完了する。次のリポジトリ読み取りで
            // そのスレッドをブロックしてはならない。
            scanned = scanned.thenComposeAsync(ignored -> {
                requireOpen(closed);
                ToolExecutionRecord current = executionState.requireExecution(context, candidate.getExecutionCallId());
                return current.needsReconciliation()
                        ? executionReconciler.reconcileInContext(context, current, true).thenApply(result -> null)
                        : CompletableFuture.completedFuture(null);
            });
        }
        // Yield between pages even when every status completes synchronously.
        // すべての状態照会が同期的に完了する場合でも、ページの間で他の処理に実行を譲る。
        return scanned.thenComposeAsync(ignored -> {
            if (batch.size() < 100) {
                observeScannedBackgroundProcesses(context);
                return CompletableFuture.completedFuture(context);
            }
            return scanExecutions(context, session,
                    batch.get(batch.size() - 1).getExecutionCallId());
        });
    }

    /**
     * A background `:process` row stays PREPARED for the process's life, so
     * the reconcile filter above never reaches it — after the last page,
     * observe each live one from durable evidence: a provable exit settles
     * the row here, and anything else keeps it holding. Every observation
     * is fire-and-forget (an acquire never waits on it) and per-row
     * isolated (a store fault or a broken control must never fail an
     * acquire); the release sweep or a later scan asks again. The release
     * sweep's per-row prelude in {@code settleUnprovenBackgroundRows} is
     * the same shape, kept separate because it owns the in-memory index
     * and the status→terminate→status follow-up.
     *
     * バックグラウンドの :process 行はプロセスの存続中ずっと PREPARED のため、上の照合フィルターの
     * 対象にならない。最終ページの後に、永続化した証拠に基づいてアクティブな各行を観測する。
     * 終了を証明できればここで確定し、それ以外なら保持を続ける。各観測は結果を待たずに開始し、
     * 行ごとに障害を分離する。取得処理はその完了を待たず、ストア障害や壊れた制御処理で失敗してはなら
     * ない。解放時の走査または後のスキャンで再び問い合わせる。settleUnprovenBackgroundRows
     * にある解放時の走査の行単位の前処理も同じ形だが、そちらはメモリ内インデックスと後続の「状態確認
     * →終了要求→状態確認」を所有するため分けている。
     */
    private void observeScannedBackgroundProcesses(SessionContext context) {
        List<ToolExecutionRecord> rows;
        try {
            rows = durableBackgroundProcessRows(context);
        } catch (RuntimeException listing) {
            return;
        }
        for (ToolExecutionRecord row : rows) {
            if (row.isTerminal()) {
                continue;
            }
            ToolExecutionRecord invocation;
            try {
                invocation = executionState.requireExecution(context, referenceString(
                        row.getReference(), "processOf"));
            } catch (RuntimeException missing) {
                continue;
            }
            ToolExecutionRecord parent = invocation;
            CompletableFuture.completedFuture(null)
                    .thenComposeAsync(ignored -> observeScannedProcessRow(
                            context, parent, row))
                    .exceptionally(failure -> null);
        }
    }

    private CompletionStage<ToolExecutionRecord> observeProcessRow(
            SessionContext context, ToolExecutionRecord invocation,
            ToolExecutionRecord process) {
        return controlProcessRow(context, invocation, process,
                statusKind(process), true);
    }

    /**
     * The scan's read-only maintenance ask runs unfenced: it must not hold
     * `activeControls` past the sweep's own proof, or a release that settled
     * every row would still refuse `runtime_session_busy` solely for the
     * outstanding status answer (#13830 review).
     *
     * スキャン時の読み取り専用の保守照会はフェンスを取らない。走査で終了を確認した後も
     * activeControls を保持すると、すべての行を確定した解放処理が、状態応答が未着という理由だけで
     * runtime_session_busy を返してしまう（#13830 レビュー）。
     */
    private CompletionStage<ToolExecutionRecord> observeScannedProcessRow(
            SessionContext context, ToolExecutionRecord invocation,
            ToolExecutionRecord process) {
        return controlProcessRow(context, invocation, process,
                statusKind(process), false);
    }

    /**
     * A hold row's family names its maintenance kinds: the background Shell
     * rides {@code shell-status}/{@code shell-terminate}, the Monitor watch
     * {@code monitor-status}/{@code monitor-stop}. The sweep and the scan
     * only ever touch hold rows, so the family is always present.
     *
     * 保持行の種別によって保守操作が決まる。バックグラウンド Shell は shell-status と
     * shell-terminate、Monitor の監視は monitor-status と monitor-stop を使う。走査とスキャンは保持
     * 行だけを扱うので、種別は必ず存在する。
     */
    private static String statusKind(ToolExecutionRecord process) {
        ManagedHoldFamily family = ManagedHoldFamily.of(process);
        if (family == null) {
            throw invalid("runtime_control_operation_invalid",
                    "A hold row's dispatch mode is required");
        }
        return family.statusKind();
    }

    private static String stopKind(ToolExecutionRecord process) {
        ManagedHoldFamily family = ManagedHoldFamily.of(process);
        if (family == null) {
            throw invalid("runtime_control_operation_invalid",
                    "A hold row's dispatch mode is required");
        }
        return family.stopKind();
    }

    /**
     * One maintenance operation against a background process's physical
     * owner. An `exited` answer settles the row with that evidence —
     * terminal for both the status read and the stop the release asks
     * for, whose answer carries the same receipt view; anything else
     * keeps the row active and holding, exactly the wedge semantics.
     *
     * バックグラウンドプロセスの実体を所有する側に対する 1 回の保守操作。exited の応答ならその証拠で
     * 行を確定する。状態照会でも解放時の停止要求でも、同じ受領記録の内容を含む応答によって終端と
     * なる。他の応答なら、進めないときの仕様どおり、行をアクティブなままにして保持を続ける。
     */
    private CompletionStage<ToolExecutionRecord> controlProcessRow(
            SessionContext context, ToolExecutionRecord invocation,
            ToolExecutionRecord process, String kind) {
        return controlProcessRow(context, invocation, process, kind, true);
    }

    private CompletionStage<ToolExecutionRecord> controlProcessRow(
            SessionContext context, ToolExecutionRecord invocation,
            ToolExecutionRecord process, String kind, boolean fenced) {
        if (process.isTerminal()) {
            return CompletableFuture.completedFuture(process);
        }
        Map<String, Object> operation = new LinkedHashMap<>();
        operation.put("kind", kind);
        operation.put("sessionKey", Map.of(
                "tenantId", context.session().getScope().getTenantId(),
                "workspaceId", context.session().getScope().getWorkspaceId(),
                "sessionId", context.session().getHarnessSessionId()));
        operation.put("operationId", process.getExecutionCallId());
        operation.put("targetOperationId",
                referenceString(invocation.getReference(), "callId"));
        if (fenced) {
            context.beginControl();
        }
        return mapFailure(safeStage(() -> {
            bindingRegistry.requireUsableLease(context);
            return transport.control(context.lease(), context.session(),
                    operation);
        }), "runtime_shell_status_failed", "Shell status lookup failed")
            .thenApply(view -> {
                if (!(view instanceof Map<?, ?> answer)
                        || !"exited".equals(answer.get("state"))) {
                    return process;
                }
                executionState.settleBackgroundProcess(process, (Map<String, Object>) view);
                ToolExecutionRecord current = executionRepository
                        .findByExecutionCallId(process.getExecutionCallId());
                return current == null ? process : current;
            })
            .whenComplete((ignored, error) -> {
                if (fenced) {
                    context.endControl();
                }
            });
    }

    /**
     * Before a release computes its busy check, every hold row this Broker
     * admitted for the Session asks its physical owner once: a proven exit
     * settles the row here, and anything else simply keeps it — the busy or
     * held answer behind it then stands on what is actually still running.
     * A failed lookup moves on, because busy remains the accurate answer
     * for what could not be proven. Only a drain issues each live row's
     * stop; a routine release observes and holds.
     *
     * 解放に際して使用中かどうかを判定する前に、この Broker がセッションに対して受け付けた各保持行
     * について、その実体を所有する側に一度だけ問い合わせる。終了が証明できればここで確定し、
     * それ以外は保持する。その後の使用中または保持中の応答は、実際にまだ動いている処理に基づく。
     * 照会に失敗しても次に進む。終了を確認できなかった対象については使用中が正しい答えだからである。
     * 稼働中の各行に停止を要求するのはドレインだけで、通常の解放は観測と保持だけを行う。
     */
    CompletionStage<Void> settleUnprovenBackgroundRows(
            SessionContext context, boolean drain) {
        CompletionStage<Void> chain = CompletableFuture.completedFuture(null);
        List<String> processIds;
        List<ToolExecutionRecord> durable = durableBackgroundProcessRows(
                context);
        context.lock();
        try {
            for (ToolExecutionRecord row : durable) {
                context.backgroundProcesses().add(row.getExecutionCallId());
            }
            processIds = new ArrayList<>(context.backgroundProcesses());
        } finally {
            context.unlock();
        }
        for (String processId : processIds) {
            ToolExecutionRecord row = executionRepository
                    .findByExecutionCallId(processId);
            if (row == null || row.isTerminal()) {
                context.lock();
                try {
                    context.backgroundProcesses().remove(processId);
                } finally {
                    context.unlock();
                }
                continue;
            }
            ToolExecutionRecord invocation;
            try {
                invocation = executionState.requireExecution(context,
                        referenceString(row.getReference(), "processOf"));
            } catch (RuntimeException notOurs) {
                continue;
            }
            // Status first. A drain gives a row the owner still counts
            // running one stop it must prove — an unproven stop keeps the
            // hold, and the busy answer behind it stays accurate. A routine
            // release stops nothing: the run holds its Runtime for as long
            // as it needs it, and the release answers held instead.
            // 先に状態を確認する。ドレインでは、所有者がまだ実行中と認識する行に 1 回停止を求め、
            // その証拠を必要とする。停止を証明できない場合は保持を続けるため、その後の使用中の応答も正確で
            // ある。通常の解放は何も停止せず、実行は必要な間 Runtime を保持し、解放要求には保持中と応答
            // する。
            chain = chain.thenCompose(ignored -> observeProcessRow(
                    context, invocation, row)
                    .thenCompose(current -> !drain || current.isTerminal()
                            ? CompletableFuture.completedFuture(current)
                            : controlProcessRow(context, invocation, current,
                                    stopKind(current)))
                    .thenCompose(current -> !drain || current.isTerminal()
                            ? CompletableFuture.completedFuture(current)
                            : observeProcessRow(context, invocation, current))
                    .thenApply(current -> {
                        if (current.isTerminal()) {
                            context.lock();
                            try {
                                context.backgroundProcesses().remove(processId);
                            } finally {
                                context.unlock();
                            }
                        }
                        return (Void) null;
                    })
                    .exceptionally(failure -> null));
        }
        return chain;
    }

    /**
     * The mount handback's guarded second half, after the observe-only sweep:
     * re-check the claim under the lock, refuse while any operation is active
     * (the swept background rows excluded), then re-read WITHOUT the exclusion
     * so a background row the sweep could not prove stopped keeps the mount
     * instead of being handed back over a running writer (#13800
     * observe-and-hold). A settled execution whose capture never proved its
     * writer stopped keeps the mount for good. Kept beside the sweep so the
     * broker facade stays under its size ratchet.
     *
     * 観測だけの走査が終わった後の、マウント返却の後半処理。ロック下で操作権を再検査し、走査済みの
     * バックグラウンド行を除いてアクティブな操作があれば拒否する。続いてその除外を外して読み直し、
     * 走査で停止を確認できなかった行があれば、書き込み元が稼働中にマウントを返さず保持する（#13800、
     * 観測して保持）。実行が確定してもキャプチャ処理で書き込み元の停止を確認できなかった場合は、
     * マウントを保持し続ける。Broker の窓口クラスを定められたサイズ上限内に保つため、走査の近くに
     * 置く。
     */
    CompletionStage<Boolean> releaseMountAfterSweep(SessionContext context,
            String claimId, String runtimeId) {
        context.lock();
        try {
            if (!claimId.equals(context.mountClaim())) {
                throw conflict("runtime_session_conflict",
                        "Mount claim was superseded by a later acquire");
            }
            if (context.hasActiveControl()
                    || executionRepository.hasActiveByRuntimeSession(
                            context.binding().getBindingId(),
                            context.binding().getGeneration(), runtimeId,
                            new HashSet<>(context.backgroundProcesses()))) {
                throw conflict("runtime_session_busy",
                        "Runtime Session has an active operation");
            }
            // The observation settles only provable exits; a background row
            // still live or unproven keeps the mount. Re-read without the
            // exclusion so a row the sweep could not settle is never handed
            // back over.
            // 観測で確定するのは終了を証明できた行だけである。稼働中または未確認のバックグラウンド行は
            // マウントを保持する。除外を外して再度読み取り、走査で確定できなかった行があるままマウントを
            // 返却することを防ぐ。
            if (executionRepository.hasActiveByRuntimeSession(
                    context.binding().getBindingId(),
                    context.binding().getGeneration(), runtimeId)) {
                throw conflict("runtime_session_busy",
                        "Runtime Session has an active background process");
            }
            if (executionRepository.hasUnprovenCaptureByRuntimeSession(
                    context.binding().getBindingId(),
                    context.binding().getGeneration(), runtimeId)) {
                throw conflict("workspace_writer_unproven",
                        "A settled execution never proved its writer stopped");
            }
            return safeStage(() -> transport.releaseMount(context.lease(),
                    context.session())).toCompletableFuture();
        } finally {
            context.unlock();
        }
    }

    /**
     * The durable ledger knows every background process this Session was
     * ever admitted for; the in-memory index only knows the ones this
     * Broker process admitted itself. Without the backfill a fresh context
     * — every release path after a Broker restart — sweeps nothing, and
     * the non-terminal `:process` row answers busy forever. The scan stays
     * inside the repository's Session-and-generation fence, so a stale
     * cross-generation row never enters the sweep or the busy-check
     * exclusion set.
     *
     * 永続台帳は、このセッションに対して過去に受け付けたすべてのバックグラウンドプロセスを把握する。
     * メモリ内インデックスが把握するのは、この Broker プロセス自身が受け付けたものだけである。
     * 補完しないと、新しいコンテキスト（Broker 再起動後のすべての解放経路）の走査には何も現れず、
     * 終端に達していない :process 行が使用中を返し続ける。スキャンはリポジトリのセッションと世代の
     * フェンス内に限り、古い他世代の行は走査にも使用中判定の除外集合にも入らない。
     */
    private List<ToolExecutionRecord> durableBackgroundProcessRows(
            SessionContext context) {
        RuntimeSessionRecord session = sessionRepository.findById(
                context.session().getScope(),
                context.session().getRuntimeSessionId());
        if (session == null) {
            return List.of();
        }
        List<ToolExecutionRecord> rows = new ArrayList<>();
        String after = null;
        for (;;) {
            List<ToolExecutionRecord> batch = executionRepository
                    .findBackgroundProcesses(session, after, 100);
            if (batch.isEmpty()) {
                return rows;
            }
            rows.addAll(batch);
            if (batch.size() < 100) {
                return rows;
            }
            after = batch.get(batch.size() - 1).getExecutionCallId();
        }
    }
}
