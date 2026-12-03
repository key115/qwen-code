package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.protocol.ProviderRuntimeProtocol;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

// 【補足】このファイルの役割: ツール実行 1 回分（LLM が要求した 1 つのツール呼び出し）の、DB に永続化される不変レコード。
// 識別情報（どの Harness Session / Runtime Session / ターン / ツール呼び出しか）、担当（dispatch claim）、
// 状態、結果をまとめて持つ。ToolExecutionRepository（JDBC 実装）で保存され、runtime-broker の RuntimeBrokerService が
// 状態遷移させる。コンストラクタで多くの整合性条件を検査するため、矛盾した状態のレコードは作れない。
// 主なフィールド:
// - executionCallId: 実行 ID / idempotencyKey: 冪等キー（同じ要求の再送を 1 件にまとめる）
// - bindingId / runtimeGeneration: どの Runtime の何世代目で実行するか
// - turnId / toolCallId: Harness 側のターン ID（reference の promptId）と、モデルが発行したツール呼び出し ID（callId）
// - requestDigest: 要求内容のダイジェスト（同じ冪等キーで内容が違う要求を検出する）
// - reference: Runtime に送る実行参照（sessionId, promptId, callId, argsDigest / payloadDigest, dispatchMode など）
// - dispatchOwner / dispatchLeaseUntil / dispatchGeneration: Runtime へ送る担当 Broker とそのリース・世代
// - authorizedDispatchGeneration / authorizedBindingVersion: 実行許可（DISPATCHING → EXECUTING）時の証拠
// - lastSequence: Runtime から受け取った結果の最終連番、version: 楽観的ロック用
// - abandonedAt / lossEvidenceId: Runtime 喪失で放棄（ABANDONED）したときの時刻と証拠 ID
// 不変オブジェクトなので、変更は with*() / abandon() / authorizeDispatch() などで新インスタンスを作る。

/** Durable identity, ownership, and result for one Tool execution. （ツール実行 1 回分の、永続的な識別情報・担当・結果） */
public final class ToolExecutionRecord {
    // 【補足】確定時の実行結果ステータス: 未開始 / 成功 / エラー / キャンセル。
    private static final Set<String> EXECUTION_STATUSES = Set.of(
            "not_started", "success", "error", "cancelled");

    /**
     * Whether the original Runtime can still answer for this execution after
     * its dispatch answer was lost: tool v3 and provider references can be
     * observed and cancelled there, a tool v2 reference cannot.
     *
     * 日本語
     * dispatch の応答が失われた後でも、元の Runtime がこの実行について答えられるか。tool v3 と provider の参照は
     * Runtime 上で観測・キャンセルできるが、tool v2 の参照はできない。
     * 【補足】false の場合、応答喪失後は Runtime に問い合わせても状態が分からないため、UNKNOWN として扱うしかない。
     */
    public boolean observableAfterLoss() {
        return Integer.valueOf(3).equals(reference.get("runtimeProtocol"))
                || ProviderRuntimeProtocol.isReference(reference);
    }

    // 【補足】dispatch 前にキャンセルされたときの確定結果を返す。v2 なら {"executionStatus":"cancelled"}、
    // v3（runtimeProtocol=3 または deferred_v3）なら cancelledBeforeV3Start() の "not_started" 形式。
    public Map<String, Object> cancellationBeforeDispatch() {
        if (!Integer.valueOf(3).equals(reference.get("runtimeProtocol"))
                && !"deferred_v3".equals(reference.get("dispatchMode"))) {
            return Map.of("executionStatus", "cancelled");
        }
        return cancelledBeforeV3Start();
    }

    // 【補足】実行状態:
    // - PREPARED: 受け付け済み、未送出 / DISPATCHING: 担当 Broker が送出準備中（claim 取得済み、まだ実行許可前）
    // - EXECUTING: 実行許可済みで Runtime 上で実行中 / CANCEL_REQUESTED: キャンセル要求済み
    // - SETTLED: 結果確定（終端） / UNKNOWN: 担当が落ちる等で実行の成否が分からない（復旧時の照合で確定させる）
    // - ABANDONED: Runtime 喪失の証拠に基づいて放棄（終端）
    public enum State {
        PREPARED,
        DISPATCHING,
        EXECUTING,
        CANCEL_REQUESTED,
        SETTLED,
        UNKNOWN,
        ABANDONED
    }

    private final String executionCallId;
    private final String idempotencyKey;
    private final String bindingId;
    private final long runtimeGeneration;
    private final String harnessSessionId;
    private final String runtimeSessionId;
    private final String turnId;
    private final String toolCallId;
    private final String requestDigest;
    private final Map<String, Object> reference;
    private final State state;
    private final String executionStatus;
    private final Map<String, Object> result;
    private final long lastSequence;
    private final boolean cancelRequested;
    private final String dispatchOwner;
    private final Instant dispatchLeaseUntil;
    private final long dispatchGeneration;
    private final long version;
    private final Instant settledAt;
    private final Instant abandonedAt;
    private final String lossEvidenceId;
    private final Long authorizedDispatchGeneration;
    private final Long authorizedBindingVersion;

    public ToolExecutionRecord(String executionCallId, String idempotencyKey,
            String bindingId, long runtimeGeneration,
            String harnessSessionId, String runtimeSessionId, String turnId,
            String toolCallId, String requestDigest,
            Map<String, Object> reference, State state,
            String executionStatus, Map<String, Object> result,
            long lastSequence, boolean cancelRequested,
            String dispatchOwner, Instant dispatchLeaseUntil,
            long dispatchGeneration, long version, Instant settledAt) {
        // 【補足】放棄情報・実行許可の証拠を持たない旧来の呼び出し向け。最後の完全版コンストラクタに委譲する。
        this(executionCallId, idempotencyKey, bindingId, runtimeGeneration,
                harnessSessionId, runtimeSessionId, turnId, toolCallId,
                requestDigest, reference, state, executionStatus, result,
                lastSequence, cancelRequested, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, version, settledAt, null, null);
    }

    public ToolExecutionRecord(String executionCallId, String idempotencyKey,
            String bindingId, long runtimeGeneration,
            String harnessSessionId, String runtimeSessionId, String turnId,
            String toolCallId, String requestDigest, Map<String, Object> reference,
            State state, String executionStatus, Map<String, Object> result,
            long lastSequence, boolean cancelRequested, String dispatchOwner,
            Instant dispatchLeaseUntil, long dispatchGeneration, long version,
            Instant settledAt, Instant abandonedAt, String lossEvidenceId) {
        this(executionCallId, idempotencyKey, bindingId, runtimeGeneration,
                harnessSessionId, runtimeSessionId, turnId, toolCallId,
                requestDigest, reference, state, executionStatus, result,
                lastSequence, cancelRequested, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, version, settledAt, abandonedAt, lossEvidenceId,
                null, null);
    }

    public ToolExecutionRecord(String executionCallId, String idempotencyKey,
            String bindingId, long runtimeGeneration,
            String harnessSessionId, String runtimeSessionId, String turnId,
            String toolCallId, String requestDigest, Map<String, Object> reference,
            State state, String executionStatus, Map<String, Object> result,
            long lastSequence, boolean cancelRequested, String dispatchOwner,
            Instant dispatchLeaseUntil, long dispatchGeneration, long version,
            Instant settledAt, Instant abandonedAt, String lossEvidenceId,
            Long authorizedDispatchGeneration, Long authorizedBindingVersion) {
        // 【補足】完全版コンストラクタ。主な検査:
        // 1. 各 ID の形式（BrokerValues.require*）
        // 2. reference の sessionId / promptId / callId / ダイジェストが、このレコードの識別情報と一致すること
        //    （deferred_v3 では payloadDigest、それ以外は argsDigest を requestDigest と比較）
        // 3. dispatch の owner とリース期限は両方あり／両方なし、CANCEL_REQUESTED なら cancelRequested=true
        // 4. SETTLED のときだけ結果・ステータス・確定時刻を持ち、結果内の executionStatus と一致すること
        // 5. ABANDONED のときだけ放棄時刻と喪失証拠 ID を持つこと
        // 6. 実行許可の証拠は 2 項目セットで、現在の dispatch 世代と一致し、PREPARED / DISPATCHING では持たないこと
        this.executionCallId = BrokerValues.requireChildRunId(executionCallId,
                "executionCallId");
        this.idempotencyKey = BrokerValues.requireId(idempotencyKey,
                "idempotencyKey");
        this.bindingId = BrokerValues.requireBindingId(bindingId, "bindingId");
        if (runtimeGeneration <= 0) {
            throw new IllegalArgumentException(
                    "runtimeGeneration must be positive");
        }
        this.harnessSessionId = BrokerValues.requireHarnessSessionId(harnessSessionId,
                "harnessSessionId");
        this.runtimeSessionId = BrokerValues.requireRuntimeSessionId(runtimeSessionId,
                "runtimeSessionId");
        this.turnId = BrokerValues.requireId(turnId, "turnId");
        this.toolCallId = BrokerValues.requireToolCallId(toolCallId, "toolCallId");
        this.requestDigest = BrokerValues.requireId(requestDigest,
                "requestDigest");
        if (reference == null || state == null) {
            throw new IllegalArgumentException(
                    "reference and state are required");
        }
        if (!runtimeSessionId.equals(reference.get("sessionId"))
                || !turnId.equals(reference.get("promptId"))
                || !toolCallId.equals(reference.get("callId"))
                || !requestDigest.equals("deferred_v3".equals(reference.get("dispatchMode"))
                        ? reference.get("payloadDigest") : reference.get("argsDigest"))) {
            throw new IllegalArgumentException(
                    "reference identity does not match execution identity");
        }
        if (executionStatus != null
                && !EXECUTION_STATUSES.contains(executionStatus)) {
            throw new IllegalArgumentException("executionStatus is invalid");
        }
        if (lastSequence < 0 || dispatchGeneration < 0 || version < 0) {
            throw new IllegalArgumentException(
                    "sequence, generation, and version must be non-negative");
        }
        if ((dispatchOwner == null) != (dispatchLeaseUntil == null)) {
            throw new IllegalArgumentException(
                    "dispatch owner and lease must be set together");
        }
        if (state == State.CANCEL_REQUESTED && !cancelRequested) {
            throw new IllegalArgumentException(
                    "CANCEL_REQUESTED requires cancelRequested");
        }
        if (dispatchOwner != null) {
            BrokerValues.requireId(dispatchOwner, "dispatchOwner");
            if (dispatchGeneration <= 0) {
                throw new IllegalArgumentException(
                        "claimed dispatch generation must be positive");
            }
        }
        if (state == State.SETTLED
                && (executionStatus == null || result == null
                        || settledAt == null)) {
            throw new IllegalArgumentException(
                    "settled execution requires status, result, and time");
        }
        if (state == State.SETTLED
                && !executionStatus.equals(result.get("executionStatus"))) {
            throw new IllegalArgumentException(
                    "result executionStatus does not match record status");
        }
        if (state != State.SETTLED
                && (executionStatus != null || result != null
                        || settledAt != null)) {
            throw new IllegalArgumentException(
                    "non-settled execution must not have a result");
        }
        this.runtimeGeneration = runtimeGeneration;
        this.reference = BrokerValues.immutableMap(reference);
        this.state = state;
        this.executionStatus = executionStatus;
        this.result = result == null ? null
                : BrokerValues.immutableMap(result);
        this.lastSequence = lastSequence;
        this.cancelRequested = cancelRequested;
        this.dispatchOwner = dispatchOwner;
        this.dispatchLeaseUntil = dispatchLeaseUntil;
        this.dispatchGeneration = dispatchGeneration;
        this.version = version;
        this.settledAt = settledAt;
        if (state == State.ABANDONED) {
            BrokerValues.requireId(lossEvidenceId, "lossEvidenceId");
            if (abandonedAt == null) {
                throw new IllegalArgumentException("Abandonment time is required");
            }
        } else if (abandonedAt != null || lossEvidenceId != null) {
            throw new IllegalArgumentException("Only abandonment carries loss evidence");
        }
        this.abandonedAt = abandonedAt;
        this.lossEvidenceId = lossEvidenceId;
        if ((authorizedDispatchGeneration == null) != (authorizedBindingVersion == null)
                || authorizedDispatchGeneration != null
                        && (authorizedDispatchGeneration <= 0
                                || authorizedDispatchGeneration != dispatchGeneration
                                || authorizedBindingVersion < 0
                                || dispatchOwner == null
                                || state == State.PREPARED || state == State.DISPATCHING)) {
            throw new IllegalArgumentException("Dispatch authorization evidence is invalid");
        }
        this.authorizedDispatchGeneration = authorizedDispatchGeneration;
        this.authorizedBindingVersion = authorizedBindingVersion;
    }

    // 【補足】新規受け付け用のファクトリ。PREPARED 状態・結果なし・担当なし・バージョン 0 で作る。
    public static ToolExecutionRecord prepared(String executionCallId,
            String idempotencyKey, String bindingId, long runtimeGeneration,
            String harnessSessionId, String runtimeSessionId, String turnId,
            String toolCallId, String requestDigest,
            Map<String, Object> reference) {
        return new ToolExecutionRecord(executionCallId, idempotencyKey,
                bindingId, runtimeGeneration, harnessSessionId,
                runtimeSessionId, turnId, toolCallId, requestDigest,
                reference, State.PREPARED, null, null, 0, false, null, null,
                0, 0, null);
    }

    public String getExecutionCallId() {
        return executionCallId;
    }

    public String getIdempotencyKey() {
        return idempotencyKey;
    }

    public String getBindingId() {
        return bindingId;
    }

    public long getRuntimeGeneration() {
        return runtimeGeneration;
    }

    public String getHarnessSessionId() {
        return harnessSessionId;
    }

    public String getRuntimeSessionId() {
        return runtimeSessionId;
    }

    public String getTurnId() {
        return turnId;
    }

    public String getToolCallId() {
        return toolCallId;
    }

    public String getRequestDigest() {
        return requestDigest;
    }

    public Map<String, Object> getReference() {
        return reference;
    }

    public State getState() {
        return state;
    }

    public String getExecutionStatus() {
        return executionStatus;
    }

    public Map<String, Object> getResult() {
        return result;
    }

    public long getLastSequence() {
        return lastSequence;
    }

    public boolean isCancelRequested() {
        return cancelRequested;
    }

    public String getDispatchOwner() {
        return dispatchOwner;
    }

    public Instant getDispatchLeaseUntil() {
        return dispatchLeaseUntil;
    }

    public long getDispatchGeneration() {
        return dispatchGeneration;
    }

    public long getVersion() {
        return version;
    }

    public Instant getSettledAt() {
        return settledAt;
    }

    public Instant getAbandonedAt() {
        return abandonedAt;
    }

    public String getLossEvidenceId() {
        return lossEvidenceId;
    }

    public String getAbandonmentReason() {
        return state == State.ABANDONED ? "runtime_lost" : null;
    }

    // 【補足】終端（SETTLED か ABANDONED）なら、もう状態は変わらない。
    public boolean isTerminal() {
        return isSettled() || state == State.ABANDONED;
    }

    // 【補足】Runtime 側の実際の状態との照合が必要な状態か（実行中・キャンセル要求中・不明）。
    public boolean needsReconciliation() {
        return state == State.EXECUTING || state == State.CANCEL_REQUESTED
                || state == State.UNKNOWN;
    }

    // 【補足】この実行が指定の Runtime Session（バインディング・世代・Harness Session・Runtime Session が一致）に属するか。
    public boolean belongsTo(RuntimeSessionRecord session) {
        return bindingId.equals(session.getBindingId())
                && runtimeGeneration == session.getRuntimeGeneration()
                && harnessSessionId.equals(session.getSession().getHarnessSessionId())
                && runtimeSessionId.equals(session.getRuntimeSessionId());
    }

    // 【補足】Runtime 喪失時に実行を放棄（ABANDONED）する。バインディングが同じ世代の LOST で、喪失証拠を持つ場合に限る。
    // 終端の実行や、別の Runtime の喪失を理由に放棄することはできない。
    public ToolExecutionRecord abandon(RuntimeBindingRecord binding, Instant time) {
        if (isTerminal() || binding.getState() != RuntimeBindingRecord.State.LOST
                || !bindingId.equals(binding.getBindingId())
                || runtimeGeneration != binding.getGeneration()
                || binding.getLossEvidence() == null) {
            throw new IllegalArgumentException("Execution cannot be abandoned");
        }
        return new ToolExecutionRecord(executionCallId, idempotencyKey,
                bindingId, runtimeGeneration, harnessSessionId, runtimeSessionId,
                turnId, toolCallId, requestDigest, reference, State.ABANDONED,
                null, null, lastSequence, cancelRequested, dispatchOwner,
                dispatchLeaseUntil, dispatchGeneration, version, null,
                time, binding.getLossEvidence().evidenceId(),
                authorizedDispatchGeneration, authorizedBindingVersion);
    }

    public boolean isSettled() {
        return state == State.SETTLED;
    }

    public Long getAuthorizedDispatchGeneration() {
        return authorizedDispatchGeneration;
    }

    public Long getAuthorizedBindingVersion() {
        return authorizedBindingVersion;
    }

    // 【補足】現在の dispatch 世代での実行許可が、バインディングのバージョン sealedBindingVersion より前に与えられたか。
    // バインディングを封印（ドレイン開始など）した時点より前に許可された実行かどうかの判定に使う【推測】。
    public boolean wasDispatchAuthorizedBefore(long sealedBindingVersion) {
        return authorizedDispatchGeneration != null
                && authorizedDispatchGeneration == dispatchGeneration
                && authorizedBindingVersion < sealedBindingVersion;
    }

    // 【補足】DISPATCHING → EXECUTING への遷移（実行許可）。キャンセル要求がなく、claim を持ち、まだ許可されていない場合のみ。
    // 許可時の dispatch 世代とバインディングのバージョンを証拠として記録する（RuntimeBindingRepository.authorizeDispatch から使う）。
    public ToolExecutionRecord authorizeDispatch(long bindingVersion) {
        if (state != State.DISPATCHING || cancelRequested || dispatchOwner == null
                || authorizedDispatchGeneration != null) {
            throw new IllegalArgumentException("Dispatch authorization requires an unmarked claim");
        }
        return new ToolExecutionRecord(executionCallId, idempotencyKey,
                bindingId, runtimeGeneration, harnessSessionId, runtimeSessionId,
                turnId, toolCallId, requestDigest, reference, State.EXECUTING,
                null, null, lastSequence, false, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, version, null, null, null,
                dispatchGeneration, bindingVersion);
    }

    public boolean sameAuthorization(ToolExecutionRecord other) {
        return other != null
                && Objects.equals(authorizedDispatchGeneration, other.authorizedDispatchGeneration)
                && Objects.equals(authorizedBindingVersion, other.authorizedBindingVersion);
    }

    public ToolExecutionRecord withState(State nextState,
            boolean requested) {
        return copy(nextState, null, null, lastSequence, requested,
                dispatchOwner, dispatchLeaseUntil, dispatchGeneration,
                version, null);
    }

    // 【補足】結果を受け取って SETTLED にする。結果に文字列の executionStatus が必要で、連番は後戻りしてはならない。
    public ToolExecutionRecord withResult(Map<String, Object> nextResult,
            long sequence, Instant completionTime) {
        if (nextResult == null) {
            throw new IllegalArgumentException("result is required");
        }
        Object status = nextResult.get("executionStatus");
        if (!(status instanceof String)) {
            throw new IllegalArgumentException(
                    "result executionStatus is required");
        }
        if (sequence < lastSequence) {
            throw new IllegalArgumentException(
                    "result sequence must not move backwards");
        }
        return copy(State.SETTLED, (String) status, nextResult, sequence,
                cancelRequested, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, version, completionTime);
    }

    // 【補足】確定済みで v4（計測付き）を選んだ実行の結果に、計測メタデータ（diagnostics）を追加する。
    // 既に付いている場合は、同じ内容なら何もせず this を返し、内容が違えば例外（結果は一度確定したら変えない）。
    public ToolExecutionRecord withMeasurements(RuntimeToolMeasurements.Metadata metadata) {
        if (!isSettled() || !RuntimeToolMeasurements.selected(reference) || result == null) {
            throw new IllegalStateException(
                    "Only a measured settled execution accepts observations");
        }
        if (result.containsKey(RuntimeToolMeasurements.FIELD)) {
            if (!BrokerValues.sameJsonMap(RuntimeToolMeasurements.metadata(result).wireValue(),
                    metadata.wireValue())) {
                throw new IllegalArgumentException("Measured result metadata conflicts");
            }
            return this;
        }
        Map<String, Object> enriched = new LinkedHashMap<>(result);
        enriched.put(RuntimeToolMeasurements.FIELD, metadata.wireValue());
        return withResult(enriched, lastSequence, settledAt);
    }

    // 【補足】v3 の実行が開始前にキャンセルされたときの結果（未開始・応答なし・キャプチャなし）。
    public static Map<String, Object> cancelledBeforeV3Start() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("executionStatus", "not_started");
        result.put("responseParts", List.of());
        result.put("capture", null);
        return result;
    }

    public ToolExecutionRecord withUnknown() {
        // The last claim stays on the record so recovery can attest which
        // dispatcher and lease may still be executing physically.
        // 日本語: 最後の claim はレコードに残しておく。物理的にまだ実行しているかもしれない dispatcher とリースを、
        // 復旧処理が特定（attest）できるようにするため。
        return copy(State.UNKNOWN, null, null, lastSequence,
                cancelRequested, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, version, null);
    }

    public ToolExecutionRecord resolveUnknown(
            Map<String, Object> resolutionResult, Instant resolutionTime) {
        if (state != State.UNKNOWN) {
            throw new IllegalStateException("execution is not unknown");
        }
        return resolveUnsettled(resolutionResult, resolutionTime);
    }

    // 【補足】照合が必要な状態（実行中・キャンセル要求中・不明）の実行を、照合で得た結果で SETTLED にする。
    // resolveUnknown はそのうち UNKNOWN 限定の版。
    public ToolExecutionRecord resolveUnsettled(
            Map<String, Object> resolutionResult, Instant resolutionTime) {
        if (!needsReconciliation()) {
            throw new IllegalStateException("execution does not require reconciliation");
        }
        if (resolutionTime == null) {
            throw new IllegalArgumentException("resolutionTime is required");
        }
        Object status = resolutionResult == null ? null
                : resolutionResult.get("executionStatus");
        if (!(status instanceof String)) {
            throw new IllegalArgumentException(
                    "resolution executionStatus is required");
        }
        return copy(State.SETTLED, (String) status, resolutionResult,
                lastSequence, cancelRequested, dispatchOwner,
                dispatchLeaseUntil, dispatchGeneration, version,
                resolutionTime);
    }

    // 【補足】dispatch の担当（owner・リース期限・世代）と状態を更新したコピーを返す。
    public ToolExecutionRecord withDispatch(String owner, Instant leaseUntil,
            long nextDispatchGeneration, State nextState) {
        return copy(nextState, executionStatus, result, lastSequence,
                cancelRequested, owner, leaseUntil, nextDispatchGeneration,
                version, settledAt);
    }

    public ToolExecutionRecord withVersion(long nextVersion) {
        return copy(state, executionStatus, result, lastSequence,
                cancelRequested, dispatchOwner, dispatchLeaseUntil,
                dispatchGeneration, nextVersion, settledAt);
    }

    // 【補足】識別情報がすべて同じか（状態・結果・担当は比較しない）。sameRequest は executionCallId 以外で比較する版で、
    // 同じ冪等キーで届いた要求が本当に同じ内容かの確認に使う。
    public boolean sameIdentity(ToolExecutionRecord other) {
        return other != null
                && executionCallId.equals(other.executionCallId)
                && idempotencyKey.equals(other.idempotencyKey)
                && bindingId.equals(other.bindingId)
                && runtimeGeneration == other.runtimeGeneration
                && harnessSessionId.equals(other.harnessSessionId)
                && runtimeSessionId.equals(other.runtimeSessionId)
                && turnId.equals(other.turnId)
                && toolCallId.equals(other.toolCallId)
                && requestDigest.equals(other.requestDigest)
                && BrokerValues.sameJsonMap(reference, other.reference);
    }

    public boolean sameDispatch(ToolExecutionRecord other) {
        return other != null
                && Objects.equals(dispatchOwner, other.dispatchOwner)
                && Objects.equals(dispatchLeaseUntil,
                        other.dispatchLeaseUntil)
                && dispatchGeneration == other.dispatchGeneration;
    }

    public boolean hasLiveDispatchAt(Instant now) {
        return dispatchOwner != null && dispatchLeaseUntil.isAfter(now);
    }

    public boolean sameRequest(ToolExecutionRecord other) {
        return other != null
                && idempotencyKey.equals(other.idempotencyKey)
                && bindingId.equals(other.bindingId)
                && runtimeGeneration == other.runtimeGeneration
                && harnessSessionId.equals(other.harnessSessionId)
                && runtimeSessionId.equals(other.runtimeSessionId)
                && turnId.equals(other.turnId)
                && toolCallId.equals(other.toolCallId)
                && requestDigest.equals(other.requestDigest)
                && BrokerValues.sameJsonMap(reference, other.reference);
    }

    private ToolExecutionRecord copy(State nextState, String nextStatus,
            Map<String, Object> nextResult, long sequence, boolean requested,
            String owner, Instant leaseUntil, long nextDispatchGeneration,
            long nextVersion, Instant completionTime) {
        return new ToolExecutionRecord(executionCallId, idempotencyKey,
                bindingId, runtimeGeneration, harnessSessionId,
                runtimeSessionId, turnId, toolCallId, requestDigest,
                reference, nextState, nextStatus, nextResult, sequence,
                requested, owner, leaseUntil, nextDispatchGeneration,
                nextVersion, completionTime, abandonedAt, lossEvidenceId,
                authorizedDispatchGeneration, authorizedBindingVersion);
    }
}
