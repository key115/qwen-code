package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.workspace.ResidentReclamation;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.RuntimeBroker.ResidentWorkspace;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.spi.KubernetesMaintenanceClient;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
// 【補足】このファイルの役割: 常駐ワークスペース退役手順（ResidentWorkspaceRetirementService）の状態を
// 永続化するリポジトリのインターフェース。実装は persistence の ResidentWorkspaceRetirementStore。
// Kubernetes への操作（Pod 削除・finalizer 変更）は「begin で試行を記録 → API 呼び出し → complete で結果を記録」
// の 2 段階で残すことで、応答が失われても状態が UNKNOWN として残り、二重実行を防げるようにしている。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public interface ResidentRetirementRepository {
    // 【補足】退役要求。各 ID は空でなく UTF-8 で 512 バイト以下、制御文字・サロゲートを含まないこと。
    record Request(
            String tenantId,
            String workspaceId,
            long workspaceGeneration,
            String actorId,
            String retirementId) {
        public Request {
            for (String value : new String[] {tenantId, workspaceId, actorId, retirementId}) {
                require(value != null && !value.isBlank() && value.getBytes(StandardCharsets.UTF_8).length <= 512
                        && value.codePoints().noneMatch(point -> point < 32 || point >= 127 && point <= 159
                                || point >= 0xd800 && point <= 0xdfff));
            }
            require(workspaceGeneration > 0);
        }
    }

    // 【補足】以下は inspect() などが返す状態表示用の record:
    // - AttemptStatus: Pod 削除の各試行（順番、resourceVersion、状態、HTTP ステータス、応答のハッシュ）
    // - FinalizerAttemptStatus: finalizer 追加/削除の各試行（action が ADD / REMOVE）
    // - Status: 退役全体の状態（state は NOT_STARTED / DRAINING / RELEASED など）
    // - Completion: 完了時の受領証ハッシュ・データ方針・解放したリビジョン
    // - Attempt: 永続化済みの試行（作業キー、所有者、世代、送信する本文）
    record AttemptStatus(
            int ordinal,
            String resourceVersion,
            String state,
            Integer httpStatus,
            String responseSha256) {}

    record FinalizerAttemptStatus(
            int ordinal,
            String action,
            String resourceVersion,
            String state,
            Integer httpStatus,
            String responseSha256) {}

    record Status(
            String retirementId,
            String state,
            String bindingId,
            long runtimeGeneration,
            List<AttemptStatus> attempts,
            List<FinalizerAttemptStatus> finalizerAttempts,
            Completion completion) {}

    record Completion(String receiptSha256, String dataPolicy, Long releasedRevision) {}

    record Attempt(String workKey, String owner, long generation, byte[] body) {}

    // 【補足】主なメソッド:
    // - begin / inspect: 退役の開始・現状取得、selected / original: 対象ワークスペースと元のバインディング
    // - beginDeletion / completeDeletion: Pod 削除試行の記録（begin が null を返したら既に試行済み）
    // - recordBaseline / beginFinalizer / completeFinalizer: 基準状態と finalizer 操作の記録
    // - recordCleanup / release: 後片付けの受領証の記録と、所有権の解放
    void completeDeletion(Request request, ResidentWorkspace selected, Attempt attempt, KubernetesMaintenanceClient.DeleteResponse response);
    Attempt beginDeletion(Request request, ResidentWorkspace selected, String workKey, String resourceVersion, byte[] body);
    void recordBaseline(Request request, ResidentWorkspace selected, ResidentReclamation.Baseline observed, String finalizer);
    Status release(Request request, ResidentWorkspace selected, ResidentReclamation.Receipt proof);
    void recordCleanup(Request request, ResidentWorkspace selected, ResidentReclamation.Baseline baseline, ResidentReclamation.Receipt observed, RuntimeBindingRecord original);
    void completeFinalizer(Request request, ResidentWorkspace selected, Attempt attempt, KubernetesMaintenanceClient.DeleteResponse reply);
    Attempt beginFinalizer(Request request, ResidentWorkspace selected, RuntimeBindingRecord original, String finalizer, String action, Map<String, Object> metadata, String resourceVersion, byte[] body);
    Status inspect(Request request);
    Status begin(Request request);
    ResidentWorkspace selected(Request request);
    RuntimeBindingRecord original(Request request, ResidentWorkspace selected);
    Map<String, Object> loadState(Request request);
    boolean hasDeletionAttempt(Request request, String workKey);
    boolean hasDeletionAttempts(Request request);
    int planVersion(Request request, Map<String, Object> state);
    ResidentReclamation.Baseline baseline(Map<String, Object> saved);
    ResidentReclamation.Receipt receipt(Map<String, Object> saved, RuntimeBindingRecord original);
    private static void require(boolean valid) {
        if (!valid) {
            throw new RuntimeBrokerException(
                    409,
                    "resident_retirement_unavailable",
                    "Original idle Workspace maintenance is unavailable.",
                    false);
        }
    }
}
