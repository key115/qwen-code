package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.TerminalHoldAdmission;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedHoldFamily;
import org.apache.commons.codec.digest.DigestUtils;

import java.time.Clock;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;

import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.conflict;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.mapStoreFailure;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.requireOpen;
import static com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerSupport.safeStage;

/**
 * The durable hold lifecycle for one user terminal, on behalf of
 * {@link RuntimeBrokerService}. A terminal is not a model tool call, so its
 * attach invocation is admitted and settled through the never-dispatched
 * evidence path ({@code settlePrepared}) rather than a dispatch claim; the
 * TERMINAL process row admitted beside it holds the Runtime Session until the
 * worker proves the terminal ended, exactly the background Shell/Monitor hold
 * semantics.
 *
 * RuntimeBrokerService に代わり、ユーザー端末一つの永続的な保持のライフサイクルを管理する。
 * 端末はモデルのツール呼び出しではないため、アタッチ要求はディスパッチの操作権を取らず、
 * 一度もディスパッチされていないことを証明する経路（settlePrepared）で受け付け、確定する。
 * 同時に受け付けた TERMINAL プロセス行がワーカーによる端末終了の証明まで Runtime セッションを
 * 保持する。バックグラウンド Shell や Monitor と同じ保持の仕様である。
 */
final class TerminalHolds {
    /**
     * The turn kind of a terminal's derived Runtime Session. It marks the
     * Session's purpose in the persisted record so the MCP owner page can
     * exclude it: a terminal is a second Runtime Session under the same
     * Harness Session, but never a second MCP owner. Drain and release still
     * enumerate it (they do not filter by turn kind).
     *
     * 端末から派生した Runtime セッションのターン種別。セッションの用途を永続記録に残し、MCP
     * 所有者のページから除外できるようにする。端末は同じ Harness セッションに属する 2 番目の
     * Runtime セッションだが、2 番目の MCP 所有者ではない。ドレインと解放はターン種別で絞り込まない
     * ため、引き続きこのセッションを列挙する。
     */
    public static final String TERMINAL_TURN_KIND = "terminal";

    private final RuntimeBrokerService broker;
    private final RuntimeBindingRegistry bindingRegistry;
    private final RuntimeBindingRepository bindingRepository;
    private final RuntimeSessionRepository sessionRepository;
    private final ToolExecutionRepository executionRepository;
    private final Clock clock;
    private final AtomicBoolean closed;
    // Holds whose reusing attach actually established a live PTY. Only then
    // does a failed concurrent attach have to spare the hold: another relay's
    // running PTY depends on it. Marked when the reusing attach's worker
    // terminal connects (markPtyEstablished), NOT merely when a second attach
    // re-admits — a double attach whose worker connects both fail must leave
    // the hold dischargeable, or the Session close wedges permanently. The
    // mark is re-established whenever a reusing attach reconnects, so it
    // survives a broker restart (old relay connections drop on restart).
    // 既存の保持を再利用するアタッチが実際に稼働中の PTY を確立したものを記録する。並行したアタッチの
    // 失敗時に保持を残す必要があるのは、別の中継にある稼働中の PTY がそれを必要とする場合だけである。
    // 2 回目のアタッチを再受付しただけでは記録せず、そのワーカー端末が接続した時点で
    // markPtyEstablished により記録する。2 回ともワーカー接続に失敗した場合は保持を解除できなければ、
    // セッションを永続的に閉じられない。再利用アタッチが再接続するたびに記録し直すので、Broker
    // の再起動にも対応できる。古い中継接続は再起動時に切断される。
    private final Set<String> reusedHolds = ConcurrentHashMap.newKeySet();

    TerminalHolds(RuntimeBrokerService broker,
            RuntimeBindingRegistry bindingRegistry,
            RuntimeBindingRepository bindingRepository,
            RuntimeSessionRepository sessionRepository,
            ToolExecutionRepository executionRepository,
            Clock clock, AtomicBoolean closed) {
        this.broker = broker;
        this.bindingRegistry = bindingRegistry;
        this.bindingRepository = bindingRepository;
        this.sessionRepository = sessionRepository;
        this.executionRepository = executionRepository;
        this.clock = clock;
        this.closed = closed;
    }

    /**
     * Admits the durable hold for one user terminal. Re-admitting the same
     * terminal (a reconnect) returns the existing hold.
     *
     * ユーザー端末一つの永続的な保持を受け付ける。同じ端末での再受付（再接続）なら既存の保持を返す。
     */
    CompletionStage<TerminalHoldAdmission> admit(
            String harnessSessionId, String terminalId) {
        requireOpen(closed);
        String harness = BrokerValues.requirePathSafe(
                BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId"),
                "harnessSessionId");
        String terminal = BrokerValues.requirePathSafe(
                BrokerValues.requireId(terminalId, "terminalId"), "terminalId");
        // A terminal owns a deterministic Runtime Session of its own, so the
        // relay never has to resolve one. A terminal id is only unique within
        // its Session, but these derived ids are deployment-global ledger keys,
        // so they must fold in the harness Session too — hashed to stay
        // path-safe and within the id bound. The active hold is found through
        // the Runtime Session so a reconnect reuses it, while a re-create after
        // settlement admits a fresh hold instead of handing back a settled one
        // that no longer protects a PTY.
        // 中継側でセッションを解決せずに済むよう、端末は決定的に導出した専用の Runtime セッションを所有
        // する。端末 ID の一意性は所属セッション内だけだが、導出する ID はデプロイ全体で使う台帳キー
        // なので Harness セッションも組み入れる。パスに安全な文字と ID の長さ制限に収まるようハッシュ化
        // する。Runtime セッション経由でアクティブな保持を探し、再接続ならそれを再利用する。
        // 確定後の再作成では、もはや PTY を保護しない確定済みの保持を返さず、新しい保持を受け付ける。
        String terminalKey = DigestUtils.sha256Hex(harness + ":" + terminal);
        String runtime = "terminal-" + terminalKey;
        String baseInvocationId = "terminal-attach:" + terminalKey;
        String baseProcessId = baseInvocationId + ":process";
        return mapStoreFailure(safeStage(() -> {
            ToolExecutionRecord base = executionRepository.findByExecutionCallId(baseProcessId);
            if (base != null) {
                requireTerminalHoldOwner(base, harness, runtime);
            }
            return broker.acquire(harness, runtime, TERMINAL_TURN_KIND, null, null)
                    .thenCompose(ignored -> bindingRegistry.requireReadySession(harness, runtime))
                    .thenApply(context -> {
                        context.lock();
                        try {
                            bindingRegistry.requireReadySessionRecord(context);
                            ToolExecutionRecord baseAgain = executionRepository
                                    .findByExecutionCallId(baseProcessId);
                            if (baseAgain != null) {
                                requireTerminalHoldOwner(baseAgain, harness, runtime);
                            }
                            ToolExecutionRecord active = activeTerminalHold(context);
                            if (active != null) {
                                // A second attach reuses the hold. Whether it
                                // protects a live PTY is only known once this
                                // attach's worker terminal connects; the relay
                                // records that via markPtyEstablished. Marking
                                // here would wedge the hold when both attaches
                                // fail to connect (D9-1).
                                // 2 回目のアタッチは既存の保持を再利用する。稼働中の PTY を保護するかどうかは、
                                // そのアタッチのワーカー端末が接続して初めて分かるため、中継側が markPtyEstablished
                                // で記録する。ここで記録すると両方の接続が失敗した場合に保持を解除できなくなる
                                // （D9-1）。
                                return new TerminalHoldAdmission(active, false);
                            }
                            // The first attach keeps the deterministic identity;
                            // a re-create after the previous hold settled takes
                            // a fresh one so it never collides with that row.
                            // 最初のアタッチでは決定的に導出した識別情報を使う。前の保持が確定した後の再作成では、
                            // その行と衝突しないよう新しい識別情報を取得する。
                            String invocationId = baseAgain == null
                                    ? baseInvocationId
                                    : baseInvocationId + ":" + UUID.randomUUID();
                            String processId = invocationId + ":process";
                            String digest = "sha256:" + DigestUtils.sha256Hex(terminal);
                            // The attach invocation carries the hold dispatch
                            // mode too: it is settled through the never-dispatched
                            // path and has no tool-result projection, so the
                            // lifecycle verifier must recognize it as a hold row
                            // or closing a Session that ever opened a terminal
                            // would be refused as unsettled.
                            // アタッチ要求には保持用のディスパッチモードも付ける。未ディスパッチの経路で確定し、
                            // ツール結果への変換も行わないため、ライフサイクルの検証処理には保持行として認識させる
                            // 必要がある。そうしないと、過去に端末を開いたことのあるセッションのクローズが未確定
                            // として拒否される。
                            Map<String, Object> reference = Map.of(
                                    "sessionId", runtime,
                                    "promptId", harness,
                                    "callId", terminal,
                                    "argsDigest", digest,
                                    "dispatchMode", ManagedHoldFamily.TERMINAL.dispatchMode());
                            ToolExecutionRecord candidate = ToolExecutionRecord.prepared(
                                    invocationId, invocationId,
                                    context.binding().getBindingId(),
                                    context.binding().getGeneration(),
                                    harness, runtime, harness, terminal, digest, reference);
                            ToolExecutionRecord admitted = bindingRepository.admitExecution(
                                    sessionRepository, executionRepository, candidate);
                            Map<String, Object> result = new LinkedHashMap<>();
                            result.put("executionStatus", "success");
                            result.put("responseParts", List.of());
                            result.put("capture", null);
                            executionRepository.settlePrepared(admitted, result, clock.instant());
                            broker.admitBackgroundProcess(context, admitted, ManagedHoldFamily.TERMINAL);
                            ToolExecutionRecord process = executionRepository
                                    .findByExecutionCallId(processId);
                            return new TerminalHoldAdmission(
                                    process == null ? admitted : process, true);
                        } finally {
                            context.unlock();
                        }
                    });
        }));
    }

    /** A terminal id is only unique within its Session; never hand one
     *
     * 端末 ID はそのセッション内でのみ一意である。再接続時に別のセッションの保持を渡さない。
     * Session another's hold on a reconnect. */
    private static void requireTerminalHoldOwner(ToolExecutionRecord hold,
            String harnessSessionId, String runtimeSessionId) {
        if (!hold.getHarnessSessionId().equals(harnessSessionId)
                || !hold.getRuntimeSessionId().equals(runtimeSessionId)) {
            throw conflict("runtime_terminal_hold_conflict",
                    "Terminal hold belongs to another Session");
        }
    }

    /** The non-terminal hold of this terminal's dedicated Runtime Session, or
     * null once the previous hold settled. A settled hold no longer protects a
     * re-created PTY, so the caller must admit a fresh one rather than reuse it.
     * The session carries at most one live terminal hold (admission is locked),
     *
     * この端末専用の Runtime セッションに属する、まだ終端に達していない保持を返す。
     * 以前の保持が確定済みなら null。一度確定した保持は再作成した PTY を保護しないため、呼び出し元は
     * 再利用せず新たな保持を受け付ける必要がある。受付をロックするので、このセッションが同時に持つ
     * 端末の保持は最大一つで、先頭のバックグラウンド行がそれに当たる。
     * so the first background row is that hold. */
    private ToolExecutionRecord activeTerminalHold(SessionContext context) {
        RuntimeSessionRecord session = sessionRepository.findById(
                context.session().getScope(), context.session().getRuntimeSessionId());
        if (session == null) {
            return null;
        }
        List<ToolExecutionRecord> rows = executionRepository
                .findBackgroundProcesses(session, null, 100);
        return rows.isEmpty() ? null : rows.get(0);
    }

    /**
     * Records that a reusing attach's worker terminal established a PTY on the
     * active hold. The relay calls this only when a reused (created=false)
     * attach's worker connection succeeds, so the hold is spared from a failed
     * concurrent attach's abandon exactly while a live PTY depends on it.
     *
     * 保持を再利用するアタッチのワーカー端末が、アクティブな保持に対する PTY を確立したことを記録
     * する。中継側が呼び出すのは、再利用のアタッチ（created=false）のワーカー接続に成功したときだけ
     * である。そのため、稼働中の PTY がこの保持に依存している間に限り、並行して失敗したアタッチの
     * 放棄処理から保持が守られる。
     */
    CompletionStage<Void> markPtyEstablished(String harnessSessionId, String terminalId) {
        requireOpen(closed);
        String harness = BrokerValues.requirePathSafe(
                BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId"),
                "harnessSessionId");
        String terminal = BrokerValues.requirePathSafe(
                BrokerValues.requireId(terminalId, "terminalId"), "terminalId");
        String runtime = "terminal-" + DigestUtils.sha256Hex(harness + ":" + terminal);
        return mapStoreFailure(safeStage(() -> broker.acquire(harness, runtime, TERMINAL_TURN_KIND, null, null)
                .thenCompose(ignored -> bindingRegistry.requireReadySession(harness, runtime))
                .thenAccept(context -> {
                    context.lock();
                    try {
                        bindingRegistry.requireReadySessionRecord(context);
                        ToolExecutionRecord active = activeTerminalHold(context);
                        if (active != null) {
                            requireTerminalHoldOwner(active, harness, runtime);
                            reusedHolds.add(active.getExecutionCallId());
                        }
                    } finally {
                        context.unlock();
                    }
                })));
    }

    CompletionStage<ToolExecutionRecord> abandon(
            String harnessSessionId, String terminalId, String executionCallId) {
        requireOpen(closed);
        String harness = BrokerValues.requirePathSafe(
                BrokerValues.requireHarnessSessionId(harnessSessionId, "harnessSessionId"),
                "harnessSessionId");
        String terminal = BrokerValues.requirePathSafe(
                BrokerValues.requireId(terminalId, "terminalId"), "terminalId");
        String callId = BrokerValues.requireId(executionCallId, "executionCallId");
        String runtime = "terminal-" + DigestUtils.sha256Hex(harness + ":" + terminal);
        return mapStoreFailure(safeStage(() -> broker.acquire(harness, runtime, TERMINAL_TURN_KIND, null, null)
                .thenCompose(ignored -> bindingRegistry.requireReadySession(harness, runtime))
                .thenCompose(context -> {
                    ToolExecutionRecord settled;
                    context.lock();
                    try {
                        bindingRegistry.requireReadySessionRecord(context);
                        ToolExecutionRecord active = activeTerminalHold(context);
                        // Only the hold this attach newly admitted may be
                        // discharged, and only while no reusing attach has
                        // established a live PTY on it: a reconnect hands the
                        // same row to a second relay, and once that relay's
                        // worker terminal connects a failed attempt must not
                        // settle the hold out from under the running PTY. A
                        // reuse that never connected leaves the hold
                        // dischargeable so a double failed attach cannot wedge
                        // the Session close (D9-1).
                        // 解除できるのは、このアタッチが新規に受け付けた保持であり、かつ再利用アタッチがその保持
                        // で稼働中の PTY を確立していないときだけである。再接続すると同じ行が 2 番目の中継に
                        // 渡る。そのワーカー端末が接続した後は、失敗した試行が稼働中の PTY の足元で保持を確定し
                        // てはならない。一度も接続できなかった再利用については解除可能に保ち、アタッチが 2
                        // 回とも失敗してもセッションを閉じられるようにする（D9-1）。
                        if (active == null
                                || !active.getExecutionCallId().equals(callId)
                                || reusedHolds.contains(callId)) {
                            return CompletableFuture.completedFuture(null);
                        }
                        requireTerminalHoldOwner(active, harness, runtime);
                        // The attach never produced a PTY, so there is no exit
                        // to prove; settle the hold directly instead of letting
                        // it wedge on an unknown control answer.
                        // アタッチでは PTY が一度も作られなかったため、証明すべき終了はない。成否不明の制御応答
                        // を待って停止したままにせず、保持を直接確定する。
                        Map<String, Object> result = new LinkedHashMap<>();
                        result.put("executionStatus", "success");
                        result.put("responseParts", List.of());
                        result.put("capture", null);
                        settled = executionRepository.settlePrepared(
                                active, result, clock.instant());
                        reusedHolds.remove(callId);
                    } finally {
                        context.unlock();
                    }
                    // Leave the terminal's Runtime Session acquirable: after a
                    // transient connect failure the browser retries the same
                    // deterministic id, and a RELEASED row is not re-acquirable.
                    // The Session-close drain owns its eventual release.
                    // 端末の Runtime セッションは再取得可能なままにする。一時的な接続失敗後はブラウザーが同じ
                    // 決定的な ID で再試行するが、RELEASED 行は再取得できない。
                    // 最終的な解放はセッションクローズ時のドレインが担う。
                    return CompletableFuture.completedFuture(settled);
                }))).exceptionally(error -> {
                    // A follow-up abandon after the session was released is a
                    // no-op: there is no active hold left to discharge.
                    // セッション解放後に再度放棄を要求しても、解除すべきアクティブな保持がないので何もしない。
                    Throwable cause = error.getCause() != null ? error.getCause() : error;
                    if (cause instanceof RuntimeBrokerException brokerError
                            && "runtime_session_not_acquirable".equals(brokerError.getCode())) {
                        return null;
                    }
                    if (cause instanceof RuntimeException runtimeError) {
                        throw runtimeError;
                    }
                    throw new CompletionException(cause);
                });
    }
}
