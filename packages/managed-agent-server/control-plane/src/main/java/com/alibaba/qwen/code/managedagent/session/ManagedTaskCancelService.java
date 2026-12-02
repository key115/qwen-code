package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCommandOperation;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import org.springframework.stereotype.Service;

import java.util.Map;

/**
 * H4f of #12827: admits the public task cancel as a durable
 * {@code task_cancel} command operation. The checks run in the order the
 * task contract fixes (#12847 A6): the key, current access (404 for an
 * unreadable Session or task, then 403 {@code task_forbidden}), the
 * retained idempotency record, and only for a new request the Session
 * state, the task's {@code cancel} action and the one open operation per
 * Session — the last three atomically with the insert, under the Session
 * lock. {@link TaskCancelCoordinator} delivers the admitted operation.
 *
 * #12827 の H4f。公開タスク取消を永続的な task_cancel コマンド操作として受理する。
 * 検査順は契約（#12847 A6）に従い、キー、現在のアクセス権（Session またはタスクを読めなければ
 * 404、それ以外の権限不足は 403 task_forbidden）、保持中の冪等性記録の順である。
 * 新しい要求だけは続いて Session 状態、タスクの cancel アクション、Session ごとに未完了操作が1件
 * 以内であることを確認する。最後の3検査は挿入と同じトランザクションで Session のロック下で行い、
 * 受理した操作は TaskCancelCoordinator が配送する。
 */
@Service
public class ManagedTaskCancelService {
    private final SessionLifecycleStore store;
    private final ManagedAgentService sessions;
    private final ManagedExtensionRecordStore records;
    private final RequestDigests digests;
    private final SessionLifecycleService operations;
    private final TaskCancelCoordinator coordinator;

    public ManagedTaskCancelService(SessionLifecycleStore store,
            ManagedAgentService sessions, ManagedExtensionRecordStore records,
            RequestDigests digests, SessionLifecycleService operations,
            TaskCancelCoordinator coordinator) {
        this.store = store;
        this.sessions = sessions;
        this.records = records;
        this.digests = digests;
        this.operations = operations;
        this.coordinator = coordinator;
    }

    public PublicCommandOperation cancelPublic(String tenantId,
            String actorId, String idempotencyKey, String sessionId,
            String taskId) {
        OperationAdmission admission = admit(tenantId, actorId,
                idempotencyKey, sessionId, taskId);
        return operations.publicOperation(admission.operation(),
                admission.replayed());
    }

    public WebShellCommandOperation cancelWebShell(String tenantId,
            String actorId, String idempotencyKey, String sessionId,
            String taskId) {
        OperationAdmission admission = admit(tenantId, actorId,
                idempotencyKey, sessionId, taskId);
        return operations.webShellOperation(admission.operation(),
                admission.replayed());
    }

    private OperationAdmission admit(String tenantId, String actorId,
            String idempotencyKey, String sessionId, String taskId) {
        ManagedAgentService.validateIdempotencyKey(idempotencyKey);
        // Access is current, never replayed: a caller who lost the Session,
        // the task or the role since admission gets 404 or 403 even while
        // its operation is retained.
        // アクセス権は現在のものを確認し、以前の判定を再生しない。受理後に Session、タスク、またはロール
        // への権限を失えば、操作が保持されていても 404 または 403 を返す。
        SessionRecord session = sessions.requireReadableSession(tenantId,
                actorId, sessionId);
        if (records.findTask(tenantId, sessionId, taskId).isEmpty()) {
            throw new ManagedAgentException(404, "task_not_found",
                    "The task was not found.");
        }
        sessions.requireTaskCanceller(session, actorId);
        // The digest names the task and nothing trace-only, so a retry
        // carrying another request id still replays.
        // ダイジェストにはタスクを含め、追跡だけに使う値は含めない。そのため要求 ID が異なる再試行でも
        // 結果を再生できる。
        String requestDigest = digests.digest(Map.of("sessionId", sessionId,
                "operation", "TASK_CANCEL", "taskId", taskId));
        String actorDigest = actorId == null ? ""
                : digests.digest(Map.of("actorId", actorId));
        OperationAdmission admission = store.beginTaskCancelOperation(
                tenantId, sessionId, taskId, actorDigest, idempotencyKey,
                requestDigest);
        if ("PENDING".equals(admission.operation().state())) {
            coordinator.dispatch(tenantId, sessionId,
                    admission.operation().operationId());
        }
        return admission;
    }
}
