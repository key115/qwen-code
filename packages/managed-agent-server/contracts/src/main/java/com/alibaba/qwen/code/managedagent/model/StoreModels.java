package com.alibaba.qwen.code.managedagent.model;

import com.alibaba.qwen.code.managedagent.contracts.persistence.EventIdentity;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.managedagent.repository.SessionWorktreeStore;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.Arrays;
import java.util.List;
import java.util.Map;

public final class StoreModels {
    private StoreModels() {
    }

    public static String inputItemId(String turnId) {
        return "item_" + turnId + "_input";
    }

    public record SessionRecord(String tenantId, String sessionId,
            String agentId, String agentRevision, String title,
            String status, String harnessBootId, String harnessEventEpoch,
            long harnessLastEventId, long lastSequence,
            long replayFloorSequence, long createdAt, long updatedAt,
            Long deletedAt, long version, ContextBinding workspace,
            String approvalMode, String toolProfile,
            String agentDefinitionDigest, int publicChildAgentsVersion, String modelConfigDigest,
            String memoryStoreId, boolean ownerOnly, String preview, Long lastActivity) {
        public SessionRecord(String tenantId, String sessionId, String agentId, String agentRevision,
                String title, String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence, long replayFloorSequence,
                long createdAt, long updatedAt, Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile, String agentDefinitionDigest, int publicChildAgentsVersion,
                String modelConfigDigest) {
            this(tenantId, sessionId, agentId, agentRevision, title, status, harnessBootId, harnessEventEpoch,
                    harnessLastEventId, lastSequence, replayFloorSequence, createdAt, updatedAt, deletedAt, version,
                    workspace, approvalMode, toolProfile, agentDefinitionDigest, publicChildAgentsVersion, modelConfigDigest,
                    null, false, null, null);
        }
        public SessionRecord(String tenantId, String sessionId, String agentId, String agentRevision,
                String title, String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence, long replayFloorSequence,
                long createdAt, long updatedAt, Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile, String agentDefinitionDigest, int publicChildAgentsVersion) {
            this(tenantId, sessionId, agentId, agentRevision, title, status, harnessBootId,
                    harnessEventEpoch, harnessLastEventId, lastSequence, replayFloorSequence,
                    createdAt, updatedAt, deletedAt, version, workspace, approvalMode, toolProfile,
                    agentDefinitionDigest, publicChildAgentsVersion, null);
        }
        public SessionRecord(String tenantId, String sessionId, String agentId, String agentRevision,
                String title, String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence, long replayFloorSequence,
                long createdAt, long updatedAt, Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile, String agentDefinitionDigest) {
            this(tenantId, sessionId, agentId, agentRevision, title, status, harnessBootId,
                    harnessEventEpoch, harnessLastEventId, lastSequence, replayFloorSequence,
                    createdAt, updatedAt, deletedAt, version, workspace, approvalMode, toolProfile,
                    agentDefinitionDigest, 0);
        }
        public SessionRecord(String tenantId, String sessionId,
                String agentId, String agentRevision, String title,
                String status, String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence,
                long replayFloorSequence, long createdAt, long updatedAt,
                Long deletedAt, long version, ContextBinding workspace,
                String approvalMode, String toolProfile) {
            this(tenantId, sessionId, agentId, agentRevision, title, status,
                    harnessBootId, harnessEventEpoch, harnessLastEventId,
                    lastSequence, replayFloorSequence, createdAt, updatedAt,
                    deletedAt, version, workspace, approvalMode, toolProfile,
                    null);
        }
        public SessionRecord(String tenantId, String sessionId,
                String agentId, String title, String status,
                String harnessBootId, String harnessEventEpoch,
                long harnessLastEventId, long lastSequence, long createdAt,
                long updatedAt, Long deletedAt, long version) {
            this(tenantId, sessionId, agentId, null, title, status,
                    harnessBootId, harnessEventEpoch, harnessLastEventId,
                    lastSequence, 0, createdAt, updatedAt, deletedAt, version,
                    null, "yolo", null, null);
        }

        public SessionRecord withStatus(String value) {
            return new SessionRecord(tenantId, sessionId, agentId,
                    agentRevision, title, value, harnessBootId,
                    harnessEventEpoch, harnessLastEventId, lastSequence,
                    replayFloorSequence, createdAt, updatedAt, deletedAt,
                    version, workspace, approvalMode, toolProfile,
                    agentDefinitionDigest, publicChildAgentsVersion, modelConfigDigest, memoryStoreId, ownerOnly,
                    preview, lastActivity);
        }
    }

    public record TurnRecord(String tenantId, String sessionId,
            String turnId, String promptId,
            List<Map<String, Object>> input, String payloadDigest,
            String status, boolean submissionAttempted,
            String harnessEventEpoch,
            Long harnessLastEventId, String dispatchOwner,
            Long dispatchLeaseUntil, int retryCount, int consecutiveFailures,
            int budgetExemptFailures, Long retryAfter, String errorCode,
            String errorMessage,
            long createdAt, long updatedAt, Long completedAt,
            long version) {
    }

    public record EventRecord(String tenantId, String sessionId,
            long sequence, String eventId, String turnId, String type,
            Map<String, Object> data, boolean terminal, String sourceKey,
            long createdAt, int schemaVersion, int projectionVersion,
            String itemId, String contentPartId) {
        public EventRecord(String tenantId, String sessionId, long sequence,
                String eventId, String turnId, String type,
                Map<String, Object> data, boolean terminal, String sourceKey,
                long createdAt) {
            this(tenantId, sessionId, sequence, eventId, turnId, type, data,
                    terminal, sourceKey, createdAt,
                    EventIdentity.SCHEMA_VERSION,
                    EventIdentity.PROJECTION_VERSION, null, null);
        }
    }

    /**
     * Events at or below the floor may be pruned. Resynchronization reads the
     * message projection through snapshotThroughSequence, a retained wire name.
     * Reads wait when projection rebuild temporarily falls behind the floor.
     *
     * 日本語
     * 下限以下のイベントは削除されうる。再同期時には、通信上の既存名 snapshotThroughSequence が
     * 示す位置までのメッセージ投影を読む。再構築中に投影が一時的に下限より遅れている間は、読み取りを待つ。
     */
    public record ReplayWindow(long floorSequence,
            long snapshotThroughSequence) {
    }

    public record CommandRecord(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId, String status, String sessionStatusBefore,
            byte[] actorKey, long createdAt, long updatedAt) {
        public boolean admitsReplayBy(String actorId) {
            if (actorId == null || actorKey == null) {
                return false;
            }
            try {
                return Arrays.equals(actorKey,
                        ManagedWorkspaceRegistry.actorKey(tenantId, actorId));
            } catch (IllegalArgumentException error) {
                return false;
            }
        }
    }

    /**
     * H4b: a child Session's ancestry (V54). v1 children run at depth 1;
     * the tree root for a first-level child is the parent Session itself.
     *
     * 日本語
     * H4b。子 Session の系譜（V54）。v1 の子は深さ 1 で実行し、第 1 階層の子にとってツリーのルートは親 Session 自身。
     */
    public record SessionLineage(String parentSessionId, String rootSessionId,
            String parentChildRunId, int depth) {
    }

    public enum SessionMutationKind {
        RENAME,
        UNARCHIVE
    }

    public record SessionMutationCommand(String sessionId, String status,
            boolean replayed) {
    }

    public record SessionMutation(SessionRecord session, boolean replayed) {
    }

    /**
     * A synchronously settled rename: the public SQL row is the display
     * authority. The revision orders the best-effort journal notification the
     * caller sends after the settlement transaction commits.
     *
     * 日本語
     * 同期的に確定した名前変更。公開表示の正式な情報源は SQL 行。呼び出し元は
     * 確定トランザクションのコミット後に、リビジョンで順序を保ちながら可能な範囲でジャーナルに通知する。
     */
    public record SyncRename(SessionRecord session, long revision, boolean replayed) {
    }

    public enum OperationKind {
        CLOSE,
        ARCHIVE,
        DELETE,
        ACTION_RESPONSE,
        CWD_CHANGE,
        CONTEXT_COMPRESSION,
        TASK_CANCEL,
        SUBMIT_INPUT,
        CANCEL
    }

    /**
     * A durable lifecycle operation. {@code sessionStatusBefore} is the
     * Session status when it was admitted; only an operation admitted on an
     * active Session closes the Harness. The cwd fields, {@code taskId} and
     * {@code failureCode} are set only for the kinds that populate
     * them. {@code budgetExemptAttempt} counts the attempts that never
     * consumed the terminal retry budget:
     * failures that waited on an external condition (a live journal
     * writer, or Java's stale view of a restarted Harness) and, for
     * an action response, every attempt once the Harness has
     * answered — the decision is committed then and only Java's
     * projection lag remains.
     *
     * 日本語
     * 永続化するライフサイクル操作。{@code sessionStatusBefore} は操作の受理時点の
     * Session 状態で、アクティブな Session で受理された操作だけが Harness を閉じる。
     * 作業ディレクトリの各フィールドと {@code taskId}、{@code failureCode} は
     * 対応する操作種別でのみ設定する。{@code budgetExemptAttempt} は失敗確定までの
     * 再試行枠を消費しなかった試行の数。稼働中のジャーナル書き手や、再起動した Harness について Java
     * 側が古い状態を見ているなど、外部条件の解消を待った失敗を数える。Action の応答では Harness が
     * 返答した後の全試行が該当する。この時点で判断は確定し、残るのは Java 側の投影の遅れだけである。
     */
    public record OperationRecord(String tenantId, String sessionId,
            String operationId, OperationKind kind, String requestDigest,
            String state, String admissionStage, String deliveryState,
            String sessionStatusBefore, String receiptId, String leaseOwner,
            long claimGeneration, int attemptCount, String targetCwdRelative,
            Long expectedContextRevision, Long resultContextRevision,
            String failureCode, int budgetExemptAttempt,
            int lifecycleProtocolVersion, byte[] actorKey, String taskId) {
        public OperationRecord(String tenantId, String sessionId, String operationId, OperationKind kind,
                String requestDigest, String state, String admissionStage, String deliveryState,
                String sessionStatusBefore, String receiptId, String leaseOwner, long claimGeneration,
                int attemptCount, String targetCwdRelative, Long expectedContextRevision,
                Long resultContextRevision, String failureCode, int lifecycleProtocolVersion, byte[] actorKey) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state, admissionStage, deliveryState,
                    sessionStatusBefore, receiptId, leaseOwner, claimGeneration, attemptCount, targetCwdRelative,
                    expectedContextRevision, resultContextRevision, failureCode, 0, lifecycleProtocolVersion,
                    actorKey, null);
        }

        public OperationRecord(String tenantId, String sessionId, String operationId, OperationKind kind,
                String requestDigest, String state, String admissionStage, String deliveryState, String sessionStatusBefore,
                String receiptId, String leaseOwner, long claimGeneration, int attemptCount, String targetCwdRelative,
                Long expectedContextRevision, Long resultContextRevision, String failureCode) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state, admissionStage, deliveryState,
                    sessionStatusBefore, receiptId, leaseOwner, claimGeneration, attemptCount, targetCwdRelative,
                    expectedContextRevision, resultContextRevision, failureCode, 0, 0, null, null);
        }

        public OperationRecord(String tenantId, String sessionId, String operationId, OperationKind kind,
                String requestDigest, String state, String admissionStage, String deliveryState, String sessionStatusBefore,
                String receiptId, String leaseOwner, long claimGeneration, int attemptCount, String failureCode,
                int lifecycleProtocolVersion) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state, admissionStage, deliveryState,
                    sessionStatusBefore, receiptId, leaseOwner, claimGeneration, attemptCount, null, null, null,
                    failureCode, 0, lifecycleProtocolVersion, null, null);
        }

        public OperationRecord(String tenantId, String sessionId, String operationId, OperationKind kind,
                String requestDigest, String state, String admissionStage, String deliveryState, String sessionStatusBefore,
                String receiptId, String leaseOwner, long claimGeneration, int attemptCount, String failureCode) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state, admissionStage, deliveryState,
                    sessionStatusBefore, receiptId, leaseOwner, claimGeneration, attemptCount, failureCode, 0);
        }

        public OperationRecord(String tenantId, String sessionId, String operationId, OperationKind kind,
                String requestDigest, String state, String admissionStage, String deliveryState,
                String sessionStatusBefore, String receiptId, String leaseOwner, long claimGeneration, int attemptCount) {
            this(tenantId, sessionId, operationId, kind, requestDigest, state, admissionStage, deliveryState,
                    sessionStatusBefore, receiptId, leaseOwner, claimGeneration, attemptCount, null, 0);
        }
    }

    public record OperationAdmission(OperationRecord operation,
            boolean replayed) {
    }

    public record OperationTarget(String tenantId, String sessionId,
            String operationId) {
    }

    /**
     * D7-2: an operation parked recovery_blocked because its command's
     * acceptance is unknown, due for reconciliation from its kind's evidence.
     * The kind is the stored operation kind; sessionId is null for a kind that
     * belongs to no Session.
     *
     * 日本語
     * D7-2。コマンドの受理結果が不明で recovery_blocked に待機し、種別に応じた根拠との照合時刻を迎えた操作。
     * 種別は保存された操作種別で、どの Session にも属さない種別では sessionId が null。
     */
    public record ParkedOperation(String tenantId, String sessionId,
            String operationId, String kind) {
    }

    /** What an operation's own keyed evidence proves about its command. （操作自身のキーで取得した根拠により、そのコマンドについて判定できる結果。） */
    public enum Acceptance {
        COMMITTED,
        NOT_COMMITTED,
        UNKNOWN
    }

    /**
     * An evidence verdict. A not-committed one names the failure the evidence
     * proves; an unknown one leaves the operation parked.
     *
     * 日本語
     * 根拠に基づく判定。未確定と判明した場合は根拠のある失敗を示し、不明の場合は操作を待機状態に保つ。
     */
    public record AcceptanceVerdict(Acceptance acceptance,
            String failureCode) {
        public static AcceptanceVerdict committed() {
            return new AcceptanceVerdict(Acceptance.COMMITTED, null);
        }

        public static AcceptanceVerdict notCommitted(String failureCode) {
            return new AcceptanceVerdict(Acceptance.NOT_COMMITTED,
                    failureCode);
        }

        public static AcceptanceVerdict unknown() {
            return new AcceptanceVerdict(Acceptance.UNKNOWN, null);
        }
    }

    /**
     * {@code operationId} names the durable operation of a Turn input or
     * cancel command (D7-1); it is null for every other command.
     *
     * 日本語
     * {@code operationId} は Turn の入力またはキャンセルの
     * コマンドに対応する永続操作を識別する（D7-1）。それ以外のコマンドでは null。
     */
    public record Admission(String sessionId, String turnId,
            boolean replayed, boolean commandEffect, String operationId) {
        public Admission(String sessionId, String turnId, boolean replayed,
                boolean commandEffect) {
            this(sessionId, turnId, replayed, commandEffect, null);
        }
    }

    public record SessionPage(List<SessionRecord> sessions,
            boolean hasMore, Map<String, SessionWorktreeStore.Descriptor> worktrees) {
        public SessionPage(List<SessionRecord> sessions, boolean hasMore) {
            this(sessions, hasMore, Map.of());
        }
    }

    /** The fields of a Turn that its public view shows, without its input. （Turn の公開ビューに表示するフィールド。入力は含めない。） */
    public record TurnSummary(String sessionId, String turnId, String status,
            long createdAt, Long completedAt, String errorCode) {
    }

    public record TurnPage(List<TurnSummary> turns, boolean hasMore) {
    }

    public record EventPage(List<EventRecord> events, boolean hasMore) {
    }

    public record ItemPartRecord(String partId, String type, String text,
            long firstSequence, long lastSequence, long createdAt,
            long updatedAt, long revision) {
    }

    public record ItemRecord(String tenantId, String sessionId,
            String itemId, String turnId, String type, String role,
            String status, Map<String, Object> attributes,
            long firstSequence, long lastSequence, long createdAt,
            long updatedAt, long revision, List<ItemPartRecord> content) {
    }

    public record MessagePage(List<ItemRecord> items, List<EventRecord> events,
            boolean hasMore, String nextCursor, long coveredSequence, long throughSequence) {}

    public record MaterializationTarget(String tenantId, String sessionId) {
    }

    public record MaterializationResult(boolean advanced,
            long coveredSequence) {
    }

    /** A Session whose Snapshot covers more than its replay floor. （スナップショットが再生可能な下限より先までをカバーする Session。） */
    public record ReplayFloorTarget(String tenantId, String sessionId) {
    }

    /** A Session named across tenants. （テナントをまたいで識別する Session。） */
    public record SessionKey(String tenantId, String sessionId) {
    }

    public record DispatchTarget(String tenantId, String sessionId,
            String turnId) {
    }

    public record ProjectedEvent(String type, Map<String, Object> data,
            boolean terminal, String terminalStatus, String errorCode,
            String errorMessage) {
    }

    public record HarnessEvent(long sourceId, String sourceKey,
            ProjectedEvent projection) {
    }
}
