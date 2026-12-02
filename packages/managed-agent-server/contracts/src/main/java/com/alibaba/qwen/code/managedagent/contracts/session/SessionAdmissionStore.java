package com.alibaba.qwen.code.managedagent.contracts.session;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionOptions;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.CommandRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationCommand;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.List;
import java.util.Map;
import java.util.Optional;

/**
 * Session, Turn and command admission: creation, idempotent replay,
 * mutations and synchronous rename settlement.
 *
 * 日本語
 * Session、Turn、コマンドの受理。作成、冪等な再生、変更、名前変更の同期的な確定を扱う。
 */
public interface SessionAdmissionStore {
    public default Admission insertSessionCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String agentId,
            String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest) {
        return insertSessionCommand(tenantId, null, operation,
                idempotencyKey, requestDigest, agentId, requestedRevision,
                title, input, payloadDigest);
    }

    public Admission insertSessionCommand(String tenantId, String actorId,
            String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest);

    public default Admission insertSessionCommand(String tenantId, String actorId,
            String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest,
            SessionModelConfig modelConfig) {
        if (modelConfig != null) {
            throw new UnsupportedOperationException("Session model configuration is unavailable");
        }
        return insertSessionCommand(tenantId, actorId, operation, idempotencyKey,
                requestDigest, agentId, requestedRevision, title, input, payloadDigest);
    }

    public default Admission insertSessionCommand(String tenantId, String actorId,
            String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest,
            SessionModelConfig modelConfig, String memoryStoreId) {
        if (memoryStoreId != null) {
            throw new UnsupportedOperationException("Session memory is unavailable");
        }
        return insertSessionCommand(tenantId, actorId, operation, idempotencyKey,
                requestDigest, agentId, requestedRevision, title, input, payloadDigest, modelConfig);
    }

    /**
     * H4b: creates a child Session under its parent's exact binding,
     * stamping the lineage in the same transaction. The idempotency key
     * derives from the parent's committed launch, so a replay returns the
     * original admission and never mints a second Session. The caller is
     * the control plane (the relay), so this path deliberately skips the
     * public actor/workspace checks — the parent's row carries them.
     *
     * 日本語
     * H4b。親とまったく同じ紐付けで子 Session を作成し、親子関係も同じトランザクションで記録する。
     * 冪等性キーは親で確定済みの起動から導くので、再生は元の受理結果を返し、別の Session を作らない。呼び出し元は
     * コントロールプレーンの中継処理であり、主体と Workspace の情報は親行が保持するため、公開経路の検査は省く。
     */
    public default StoreModels.Admission insertChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage) {
        throw new UnsupportedOperationException("Child Session creation is unavailable");
    }

    public default StoreModels.Admission insertPublicChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey, String requestDigest,
            String title, List<Map<String, Object>> input, String payloadDigest,
            StoreModels.SessionLineage lineage, JsonNode snapshot) {
        throw new UnsupportedOperationException("Public child Session creation is unavailable");
    }

    /**
     * The isolation slice (#13753 I1): the same creation, bound to the
     * child run's ready child Workspace. The child's row takes the
     * Workspace's directory instead of the parent's; the creating
     * transaction locks the Workspace row and refuses unless it is ready,
     * unfinished, prepared from the parent's current Workspace and storage,
     * and names {@code childCwdRelative}.
     *
     * 日本語
     * 分離実行の機能（#13753 I1）。同じ作成処理で、子 run 用に準備済みの子 Workspace に
     * 紐付ける。子行は親のものではなくこの Workspace のディレクトリを使う。作成トランザクションで
     * Workspace 行をロックし、準備済みで未終了、親の現在の Workspace およびストレージから準備され、
     * {@code childCwdRelative} を指定している場合だけ受け付ける。
     */
    public default StoreModels.Admission insertChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage,
            String childCwdRelative) {
        throw new UnsupportedOperationException("Child Session creation is unavailable");
    }

    /**
     * The child directory a child run's Workspace recorded, or null before
     * its layout was recorded. Readiness is the creating transaction's to
     * check, so a replay still answers once the Workspace moved on.
     *
     * 日本語
     * 子 run の Workspace に記録された子ディレクトリ。配置の記録前は null。
     * 準備の完了は作成トランザクションが確認するため、Workspace が次の状態に移っても再生時に応答できる。
     */
    public default String findChildWorkspaceCwd(String tenantId,
            String parentSessionId, String childRunId) {
        return null;
    }

    /** The replay of {@link #insertChildSessionCommand}: same key and
     *
     * 日本語
     * {@link #insertChildSessionCommand} の再生。キーとダイジェストが一致すれば元の受理結果を返し、どちらかが違えば競合とする。
     * digest answers the original admission; either mismatch conflicts. */
    public default StoreModels.Admission replayChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest) {
        throw new UnsupportedOperationException("Child Session creation is unavailable");
    }

    /** A child Session's persisted lineage, or null for a root Session. （子 Session に永続化した親子関係。ルート Session では null。） */
    public default StoreModels.SessionLineage findChildLineage(String tenantId,
            String sessionId) {
        return null;
    }

    /**
     * Creates a Workspace-bound Session from one named command. The
     * default fails closed: an implementation that has not opted into
     * workspace creation refuses it wholesale rather than silently
     * accepting a capability it cannot honor.
     *
     * 日本語
     * 名前を付けた 1 つのコマンドから Workspace に紐付く Session を作成する。
     * Workspace 対応の作成を実装していない場合は、対応できない機能を受け付けないよう、既定ではこの要求全体を拒否する。
     */
    public default Admission insertWorkspaceSessionCommand(SessionCreationCommand command) {
        throw new UnsupportedOperationException("Workspace session creation is unavailable");
    }

    public Optional<Admission> findWorkspaceCreateReplay(String tenantId,
            String actorId, String idempotencyKey, String requestDigest);

    public default WebShellSessionOptions workspaceSessionOptions(
            String tenantId, String agentId) {
        throw new UnsupportedOperationException("Approval mode selection is unavailable");
    }

    public Admission replayWorkspaceSessionCommand(String tenantId, String actorId,
            String idempotencyKey, String requestDigest);

    public Admission insertTurnCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            List<Map<String, Object>> input, String payloadDigest);

    /**
     * The actor-carrying variant records the caller on the command receipt,
     * so the receipt's replay answers the actor who recorded it — an
     * OPERATOR's own retry of his own key — and not only the creator. The
     * default drops the actor for implementations that cannot record it.
     *
     * 日本語
     * 主体を受け取る形式では、呼び出し元をコマンドの受領記録に保存する。再生時は作成者だけでなく、その記録を残した主体にも結果を
     * 返せる（OPERATOR が自分のキーで再試行する場合など）。主体を記録できない実装向けの既定動作では、この引数を使わない。
     */
    public default Admission insertTurnCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            List<Map<String, Object>> input, String payloadDigest,
            String actorId) {
        return insertTurnCommand(tenantId, operation, idempotencyKey,
                requestDigest, sessionId, input, payloadDigest);
    }

    public Admission insertCancelCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId);

    /** The actor-carrying twin of {@link #insertTurnCommand}. （{@link #insertTurnCommand} に呼び出し主体を渡せる形式。） */
    public default Admission insertCancelCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId, String actorId) {
        return insertCancelCommand(tenantId, operation, idempotencyKey,
                requestDigest, sessionId, turnId);
    }

    public SessionMutationCommand beginSessionMutation(String tenantId,
            String operation, String idempotencyKey, String requestDigest,
            String sessionId, SessionMutationKind kind);

    /** The actor-carrying twin of {@link #insertTurnCommand}. （{@link #insertTurnCommand} に呼び出し主体を渡せる形式。） */
    public default SessionMutationCommand beginSessionMutation(String tenantId,
            String operation, String idempotencyKey, String requestDigest,
            String sessionId, SessionMutationKind kind, String actorId) {
        return beginSessionMutation(tenantId, operation, idempotencyKey,
                requestDigest, sessionId, kind);
    }

    /**
     * Synchronous rename settlement: the SQL row is the public display
     * authority. No delivery row, claim or lease is created; the returned
     * revision orders the caller's best-effort journal notification.
     *
     * 日本語
     * 名前変更の同期的な確定。公開表示の正式な情報源は SQL 行である。配送行、処理権、
     * リースは作らず、返されたリビジョンによって、呼び出し元が可能な範囲でジャーナル通知の順序を保つ。
     */
    public StoreModels.SyncRename settleRenameSync(String tenantId, String idempotencyKey,
            String requestDigest, String sessionId, String title, String actorId);

    public SessionRecord completeSessionMutation(String tenantId, String operation,
            String idempotencyKey, String sessionId,
            SessionMutationKind kind, String title, String harnessBootId);

    /**
     * Retires the command row of a Session mutation the Harness refused
     * before completion, so the refusal does not leave the Session's
     * later lifecycle changes blocked by a {@code PENDING} row nothing
     * completes. The receipt and digest survive for same-content retries
     * and concurrent completion; completed outcomes remain replayable.
     *
     * 日本語
     * Harness が完了前に拒否した Session 変更のコマンド行を退役させる。完了させる主体の
     * ない {@code PENDING} 行で、その後のライフサイクル変更が止まるのを防ぐ。
     * 同一内容の再試行と並行する完了処理のために受領記録とダイジェストを残し、完了済みの結果は引き続き再生できる。
     */
    public void abandonSessionMutation(String tenantId, String operation,
            String idempotencyKey, String sessionId);

    public Admission replayCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest);

    public Optional<CommandRecord> findCommand(String tenantId, String operation,
            String idempotencyKey);
}
