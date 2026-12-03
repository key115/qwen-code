package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;

import java.nio.file.Files;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: CsiFileFinalizeProtocol（contracts/.../transport/CsiFileFinalizeProtocol.java）の単体テスト。
// このプロトコルは、CSI ファイル退役の最終段階で Broker が Runtime ワーカーへ送る observe / finalize 要求と、
// ワーカーが返す後片付けレシート（cleanup receipt）の形式を定める。
// フィクスチャ packages/cli/src/serve/contracts/managed-csi-file-finalize-v1.fixtures.json は
// TypeScript 側（packages/cli のワーカー実装）と共有されており、Java と TypeScript が同じバイト列・同じ正規化ハッシュを
// 生成することをこのテストで保証する（言語間の契約テスト）。VerificationFixtures.moduleRoot() は
// packages/managed-agent-server を指す前提で、そこからの相対パスで読む。
class CsiFileFinalizeProtocolTest {
    private static Map<String, Object> fixture() throws Exception {
        return ManagedCsiFilesProtocol.parse(Files.readAllBytes(
                VerificationFixtures.moduleRoot().resolve("../cli/src/serve/contracts/managed-csi-file-finalize-v1.fixtures.json")));
    }

    // 【補足】Java の CsiFileFinalizeProtocol.request() が、TypeScript 側と同じ observe/finalize 要求を組み立て、
    // 正規化（canonical）JSON の SHA-256 も一致することを検証する。手順:
    // 1. フィクスチャのインストール済みコンテキストから ContextBinding を復元し、共通フィクスチャから Pod・マウント情報を取る。
    // 2. 操作フィールド（operation・retirementId・各種 SHA-256）だけを取り出して要求を生成し、期待値と比較。
    // 3. 古い起動情報（boot、executionBoot5）では生成を拒否し、finalizationBoot6 でのみ作れることを確認。
    // 4. 操作に未知のフィールドを足すと拒否。
    @Test
    void sharesTheOriginalTypeScriptRequestsAndCanonicalHashes() throws Exception {
        var base = ManagedCsiFilesProtocolTest.fixtures();
        var expected = fixture();
        var installed = WorkspaceCsiRuntimeIdentity.map(WorkspaceCsiRuntimeIdentity.map(expected.get("observe")).get("installedContext"));
        var fields = WorkspaceCsiRuntimeIdentity.map(installed.get("binding"));
        var context = new ContextBinding((String) fields.get("tenantId"), (String) fields.get("workspaceId"),
                Long.parseLong((String) fields.get("workspaceGeneration")), (String) fields.get("storageId"),
                (String) fields.get("cwdRelative"), (String) fields.get("contextConfigRef"),
                Long.parseLong((String) fields.get("contextRevision")));
        var pod = WorkspaceCsiRuntimeIdentity.map(base.get("expectedPod"));
        var mount = WorkspaceCsiRuntimeIdentity.map(WorkspaceCsiRuntimeIdentity.map(base.get("attestationResponse")).get("mount"));
        for (String action : List.of("observe", "finalize")) {
            var request = WorkspaceCsiRuntimeIdentity.map(expected.get(action));
            var operation = new LinkedHashMap<String, Object>();
            for (String field : List.of("operation", "retirementId", "preparedCommitSha256", "frozenRequestSha256", "cutSha256")) {
                operation.put(field, request.get(field));
            }
            var actual = CsiFileFinalizeProtocol.request(WorkspaceCsiRuntimeIdentity.map(base.get("finalizationBoot6")),
                    ManagedCsiFilesProtocolTest.request(base), context, pod, mount, operation);
            assertTrue(BrokerValues.sameJsonMap(request, actual));
            assertEquals(expected.get(action + "CanonicalSha256"), WorkspaceCsiRuntimeIdentity.digest(actual));
            for (String old : List.of("boot", "executionBoot5")) {
                assertThrows(IllegalArgumentException.class, () -> CsiFileFinalizeProtocol.request(
                        WorkspaceCsiRuntimeIdentity.map(base.get(old)), ManagedCsiFilesProtocolTest.request(base), context, pod, mount, operation));
            }
            var extra = new LinkedHashMap<>(operation);
            extra.put("extra", true);
            assertThrows(IllegalArgumentException.class, () -> CsiFileFinalizeProtocol.request(
                    WorkspaceCsiRuntimeIdentity.map(base.get("finalizationBoot6")), ManagedCsiFilesProtocolTest.request(base), context, pod, mount, extra));
        }
    }

    // 【補足】ワーカーの応答（レシート）の検証:
    // - フィクスチャどおりのレシートは受理。
    // - 要求と同じキーのどれかを別値にすると拒否（他の要求へのレシートの流用を防ぐ）。
    // - cleanup のどれかのフィールドが欠ける、backend が閉じていない・ブロック中・保留操作あり・
    //   開いたファイル記述子が残っている → 拒否（後片付けが完全に終わった証拠でなければ退役を確定しない）。
    // - 未知のキーの追加、応答サイズ上限（RESPONSE_LIMIT）超過 → 拒否。
    @Test
    void acceptsOnlyTheExactCleanupReceiptAndClosedOriginalPins() throws Exception {
        var fixture = fixture();
        var request = WorkspaceCsiRuntimeIdentity.map(fixture.get("finalize"));
        var receipt = WorkspaceCsiRuntimeIdentity.map(fixture.get("receipt"));
        assertTrue(BrokerValues.sameJsonMap(receipt, CsiFileFinalizeProtocol.response(JsonCodec.encode(receipt), request)));
        for (String field : request.keySet()) {
            var crossed = new LinkedHashMap<>(receipt);
            crossed.put(field, "foreign");
            assertThrows(IllegalArgumentException.class, () -> CsiFileFinalizeProtocol.response(JsonCodec.encode(crossed), request), field);
        }
        var cleanup = WorkspaceCsiRuntimeIdentity.map(receipt.get("cleanup"));
        for (String field : cleanup.keySet()) {
            var missing = new LinkedHashMap<>(cleanup);
            missing.remove(field);
            var crossed = new LinkedHashMap<>(receipt);
            crossed.put("cleanup", missing);
            assertThrows(IllegalArgumentException.class, () -> CsiFileFinalizeProtocol.response(JsonCodec.encode(crossed), request));
        }
        var backend = WorkspaceCsiRuntimeIdentity.map(cleanup.get("backend"));
        for (var changed : List.of(Map.of("closed", false), Map.of("blocked", true), Map.of("pendingOperations", 1),
                Map.of("openDescriptors", List.of(19)))) {
            var failed = new LinkedHashMap<>(backend);
            failed.putAll(changed);
            var actualCleanup = new LinkedHashMap<>(cleanup);
            actualCleanup.put("backend", failed);
            var crossed = new LinkedHashMap<>(receipt);
            crossed.put("cleanup", actualCleanup);
            assertThrows(IllegalArgumentException.class, () -> CsiFileFinalizeProtocol.response(JsonCodec.encode(crossed), request));
        }
        var crossed = new LinkedHashMap<>(receipt);
        crossed.put("extra", true);
        assertThrows(IllegalArgumentException.class, () -> CsiFileFinalizeProtocol.response(JsonCodec.encode(crossed), request));
        assertThrows(IllegalArgumentException.class, () -> CsiFileFinalizeProtocol.response(new byte[CsiFileFinalizeProtocol.RESPONSE_LIMIT + 1], request));
    }
}
