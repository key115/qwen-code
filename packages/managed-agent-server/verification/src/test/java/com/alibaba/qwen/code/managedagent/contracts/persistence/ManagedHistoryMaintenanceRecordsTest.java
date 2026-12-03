package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ManagedHistoryMaintenanceRecords（contracts/persistence）の検証ロジックをテストする。
// 履歴メンテナンス（history maintenance）は、会話履歴が長くなりすぎたときにコンテキスト圧縮（context_compression:
// 古い履歴を LLM で要約し、コンテキストウィンドウに収める処理）を行う操作で、その進行状況を
// JSON レコードの連鎖として永続化する。フェーズは
//   admitted（受付） → generating（要約生成中） → candidate（要約候補が保存済み） → settled（確定）
// と進む。isStart() は連鎖の先頭として正しいか、isSuccessor(前, 後) は前のレコードから後のレコードへの遷移が
// 許されるか、requireRecord() はレコード単体として妥当かを判定する。
// 不正な遷移を拒否することで、クラッシュや並行実行があっても履歴が壊れないことを保証する。
class ManagedHistoryMaintenanceRecordsTest {
    private final ObjectMapper json = new ObjectMapper();

    // 【補足】「圧縮済み（compressed）」として確定するには、その前に要約候補（candidateRef）が永続化された
    // candidate フェーズを経ている必要があることを検証する。generating から直接 settled へ飛ぶ遷移や、
    // settled からの再遷移（終端からの変更）は拒否される。
    @Test
    void requiresDurableCandidateBeforeACompressedTerminalOutcome() {
        ObjectNode admitted = record("admitted", "admitted", 0);
        ObjectNode generating = record("generating", "running", 1);
        ObjectNode candidate = record("candidate", "running", 1);
        candidate.set("candidateRef", ref("candidate"));
        ObjectNode settled = candidate.deepCopy().put("phase", "settled")
                .put("outcome", "compressed").put("compactionRevision", 8);
        settled.withObject("/run").put("state", "settled");
        assertThat(ManagedHistoryMaintenanceRecords.isStart(admitted)).isTrue();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(admitted, generating)).isTrue();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(generating, candidate)).isTrue();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(candidate, settled)).isTrue();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(generating, settled)).isFalse();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(settled, settled)).isFalse();
    }

    // 【補足】要約生成の再試行（attempt を 2 に増やす）は許されるが、その際に圧縮対象の範囲
    // （historyCutSequence: どのシーケンス番号まで要約するか）を変えることは許されないことを検証する。
    // 途中で範囲が変わると、要約と実際に置き換える履歴が食い違うため。
    @Test
    void regenerationKeepsItsHistoryAndRequestPin() {
        ObjectNode generating = record("generating", "running", 1);
        ObjectNode retry = generating.deepCopy().put("attempt", 2);
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(generating, retry)).isTrue();
        retry.put("historyCutSequence", 7);
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(generating, retry)).isFalse();
    }

    // 【補足】schemaVersion 2 のレコードはモデル統計への参照（modelStatsRef）を持てることを検証する:
    //   1. v2 の admitted は連鎖の先頭になれ、v2 の generating へ遷移できる
    //   2. 旧形式（v1）の連鎖から途中で v2 へ移行することはできない（既存の連鎖はそのままの形式で完了させる）
    //   3. modelStatsRef の kind は統計用（STATS_KIND）でなければならず、MAIN_KIND を指すと不正レコード
    @Test
    void newOperationsCarryStatisticsWithoutMigratingLegacyChains() {
        ObjectNode legacy = record("admitted", "admitted", 0);
        ObjectNode current = legacy.deepCopy().put("schemaVersion", 2).putNull("modelStatsRef");
        assertThat(ManagedHistoryMaintenanceRecords.isStart(current)).isTrue();
        ObjectNode generating = record("generating", "running", 1).put("schemaVersion", 2).putNull("modelStatsRef");
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(current, generating)).isTrue();
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(legacy, generating)).isFalse();
        ObjectNode candidate = generating.deepCopy().put("phase", "candidate");
        candidate.set("candidateRef", ref("candidate"));
        candidate.set("modelStatsRef", ref("statistics").put("kind", ManagedModelDiagnostics.STATS_KIND));
        assertThat(ManagedHistoryMaintenanceRecords.isSuccessor(generating, candidate)).isTrue();
        candidate.withObject("/modelStatsRef").put("kind", ManagedModelDiagnostics.MAIN_KIND);
        assertThatThrownBy(() -> ManagedHistoryMaintenanceRecords.requireRecord(candidate))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
    }

    // 【補足】結果が noop（何もしなかった）や failed（失敗）のレコードは履歴を変更していないので、
    // 圧縮後のリビジョン（compactionRevision）を持ってはならないことを検証する。
    @Test
    void noopAndKnownFailureCannotCarryACompactionRevision() {
        for (String outcome : List.of("noop", "failed")) {
            ObjectNode settled = record("settled", outcome.equals("failed") ? "failed" : "settled", 1);
            settled.put("outcome", outcome);
            if ("failed".equals(outcome)) {
                settled.put("failureCode", "model_failed");
            }
            ManagedHistoryMaintenanceRecords.requireRecord(settled);
            settled.put("compactionRevision", 8);
            assertThatThrownBy(() -> ManagedHistoryMaintenanceRecords.requireRecord(settled))
                    .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
        }
    }

    // 【補足】指定のフェーズ・実行状態（run.state）・試行回数を持つ v1 のコンテキスト圧縮レコードを作るヘルパー。
    // 任意項目はすべて明示的に null を入れ、スキーマが要求する全キーが揃った形にしている。
    private ObjectNode record(String phase, String state, int attempt) {
        ObjectNode body = json.createObjectNode().put("schemaVersion", 1)
                .put("kind", "context_compression").put("operationId", "operation")
                .put("expectedCompactionRevision", 0).put("historyCutSequence", 5)
                .put("phase", phase).put("attempt", attempt);
        body.set("requestRef", ref("request"));
        for (String key : List.of("candidateRef", "outcome", "failureCode", "compactionRevision")) {
            body.putNull(key);
        }
        ObjectNode run = body.putObject("run").put("state", state);
        for (String key : List.of("reason", "definition", "executionCallId", "effectId", "dispatchId",
                "deliveryId", "execution", "runtime", "delivery")) {
            run.putNull(key);
        }
        return body;
    }

    // 【補足】別リソース（要求本文・要約候補・統計など）への参照を作るヘルパー。ID・種別・バイト長・SHA-256 ダイジェストを持つ。
    private ObjectNode ref(String id) {
        return json.createObjectNode().put("resourceId", id).put("kind", "managed-message")
                .put("schemaVersion", 1).put("byteLength", 2).put("digest", "a".repeat(64));
    }
}
