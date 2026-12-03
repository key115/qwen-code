package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicContextCompressionOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellContextCompressionOperation;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.stereotype.Service;

import java.util.Locale;
import java.util.Map;

// 【補足】このファイルの役割: セッションの会話履歴を圧縮（context compression / compaction: 古い履歴を要約して
// LLM のコンテキストウィンドウを空ける処理）する操作を受け付け、その状態を API 形式で返すサービス。
// 呼び出し元:
//   - server/.../api/PublicAgentController（POST /{sessionId}/compress → admitPublic()、202 Accepted で返す）
//   - server/.../api/WebShellAgentController（Web Shell 向け → admitWebShell()）
//   - session/SessionLifecycleService（操作状態の表示用に publicOperation()/webOperation() を使う【推測】）
// 実際の圧縮処理の実行（ハーネスへの依頼）は ContextCompressionCoordinator.dispatch() が非同期に行う。
// ここは「受付（admission）」と「結果の整形」だけを担う。
@Service
public class ContextCompressionService {
    private final SessionLifecycleStore store;
    private final RequestDigests digests;
    private final HarnessConnector harness;
    private final ContextCompressionCoordinator coordinator;
    private final ManagedExtensionRecordStore records;

    public ContextCompressionService(SessionLifecycleStore store, RequestDigests digests,
            HarnessConnector harness, ContextCompressionCoordinator coordinator,
            ManagedExtensionRecordStore records) {
        this.store = store;
        this.digests = digests;
        this.harness = harness;
        this.coordinator = coordinator;
        this.records = records;
    }

    // 【補足】admitPublic() / admitWebShell() は受付処理（admit）は共通で、返す DTO の型だけが異なる
    // （公開 API 用と Web Shell 用でレスポンス形式を分けている）。
    public PublicContextCompressionOperation admitPublic(String tenantId, String actorId,
            String sessionId, String key, Long revision) {
        OperationAdmission admitted = admit(tenantId, actorId, sessionId, key, revision);
        return publicOperation(admitted.operation(), admitted.replayed());
    }

    public WebShellContextCompressionOperation admitWebShell(String tenantId, String actorId,
            String sessionId, String key, Long revision) {
        OperationAdmission admitted = admit(tenantId, actorId, sessionId, key, revision);
        return webOperation(admitted.operation(), admitted.replayed());
    }

    // 【補足】圧縮操作の受付。手順:
    //   1. actorId（信頼できる操作者 ID）が無ければ 401
    //   2. 冪等性キー（idempotency key: 再送時に同じ操作とみなすためのキー）の形式を検証
    //   3. revision（期待する圧縮リビジョン）が 0 以上かつ JavaScript の安全な整数上限
    //      （Number.MAX_SAFE_INTEGER = 2^53-1 = 9007199254740991）以下であるか検証。
    //      クライアント（JS）で精度を失わない値に制限するため
    //   4. リクエスト内容のダイジェスト（digest: ハッシュ値）を作り、同じキーで異なる内容が送られたら
    //      ストア側で衝突として検出できるようにする
    //   5. store.beginContextCompression() で操作を記録（同じキーなら replayed=true で既存操作が返る）。
    //      ハーネスが圧縮に対応しているかどうかも渡し、非対応ならストア側で即失敗などの扱いになる【推測】
    //   6. 新規受付で状態が PENDING なら、コーディネーターに実行を依頼（再送時は二重実行しない）
    private OperationAdmission admit(String tenantId, String actorId, String sessionId,
            String key, Long revision) {
        if (actorId == null || actorId.isEmpty()) {
            throw new ManagedAgentException(401, "actor_required",
                    "A trusted actor is required.");
        }
        ManagedAgentService.validateIdempotencyKey(key);
        if (revision == null || revision < 0 || revision > 9_007_199_254_740_991L) {
            throw new ManagedAgentException(400, "invalid_request",
                    "expected_compaction_revision must be a nonnegative safe integer.");
        }
        String digest = digests.digest(Map.of("sessionId", sessionId,
                "operation", "CONTEXT_COMPRESSION", "expectedCompactionRevision", revision));
        OperationAdmission admitted = store.beginContextCompression(tenantId, sessionId,
                actorId, digests.digest(Map.of("actorId", actorId)), key, digest,
                revision, harness.supportsContextCompression());
        if (!admitted.replayed() && "PENDING".equals(admitted.operation().state())) {
            coordinator.dispatch(tenantId, sessionId, admitted.operation().operationId());
        }
        return admitted;
    }

    // 【補足】操作記録（OperationRecord）と、"history_maintenance" 種別の拡張記録（実行結果の詳細）を突き合わせて
    // 公開 API 用の表現を作る。状態は小文字化して返す（例: PENDING → "pending"）。
    public PublicContextCompressionOperation publicOperation(OperationRecord operation, boolean replayed) {
        JsonNode record = records.findRecord(operation.tenantId(), operation.sessionId(),
                "history_maintenance", operation.operationId()).orElse(null);
        return new PublicContextCompressionOperation(operation.operationId(), operation.sessionId(),
                "context_compression", operation.state().toLowerCase(Locale.ROOT), expected(operation),
                revision(record, expected(operation)), outcome(record), operation.failureCode(), replayed);
    }

    public WebShellContextCompressionOperation webOperation(OperationRecord operation, boolean replayed) {
        JsonNode record = records.findRecord(operation.tenantId(), operation.sessionId(),
                "history_maintenance", operation.operationId()).orElse(null);
        return new WebShellContextCompressionOperation(operation.operationId(), operation.sessionId(),
                "context_compression", operation.state().toLowerCase(Locale.ROOT), expected(operation),
                revision(record, expected(operation)), outcome(record), operation.failureCode(), replayed);
    }

    // 【補足】受付時に保存したリクエスト内容から expectedCompactionRevision を取り出す。
    private long expected(OperationRecord operation) {
        return ((Number) store.contextCompressionRequest(operation.tenantId(), operation.sessionId(),
                operation.operationId()).get("expectedCompactionRevision")).longValue();
    }

    // 【補足】レスポンスに載せる「現在の圧縮リビジョン」を決める。
    // outcome が "noop"（圧縮不要で何もしなかった）なら期待値のまま、それ以外は記録の compactionRevision、
    // 記録が無い・整数でない場合は null（まだ不明）。
    private static Long revision(JsonNode record, long expected) {
        if (record != null && "noop".equals(record.path("outcome").textValue())) {
            return expected;
        }
        return record == null || !record.path("compactionRevision").isIntegralNumber()
                ? null : record.get("compactionRevision").longValue();
    }

    // 【補足】処理が完了（phase = "settled"）していれば outcome（結果種別）を返す。
    // 未完了なら null。"failed" も null にして返すのは、失敗は failureCode 側で表現するため【推測】。
    private static String outcome(JsonNode record) {
        if (record == null || !"settled".equals(record.path("phase").asText())) {
            return null;
        }
        String outcome = record.path("outcome").textValue();
        return "failed".equals(outcome) ? null : outcome;
    }
}
