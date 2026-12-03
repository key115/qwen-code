package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import org.junit.jupiter.api.Test;

import java.nio.file.Files;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ManagedCsiFilesProtocol（contracts/.../transport/ManagedCsiFilesProtocol.java）の単体テスト。
// このプロトコルは、CSI ファイル退役用の非公開セッション（CsiFilesRetirementProfile）で Runtime Pod に渡す
// 起動情報（boot）と、ワーカーからの attestation（起動確認）の形式を定める。boot には版があり、
// 通常（boot）、実行用の版 5（executionBoot5、Broker への接続元 authority 付き）、退役確定用の版 6（finalizationBoot6）がある。
// フィクスチャ packages/cli/src/serve/contracts/managed-csi-files-v2.fixtures.json は TypeScript 側と共有（言語間契約テスト）。
// fixtures()/request()/seed()/map() は public static で、CsiFileFinalizeProtocolTest や CsiNativeReadbackProtocolTest からも使われる。
public class ManagedCsiFilesProtocolTest {
    // 【補足】共有フィクスチャを本番と同じ厳格なパーサー（ManagedCsiFilesProtocol.parse）で読み込む。
    public static Map<String, Object> fixtures() throws Exception {
        return ManagedCsiFilesProtocol.parse(Files.readAllBytes(
                VerificationFixtures.moduleRoot().resolve("../cli/src/serve/contracts/managed-csi-files-v2.fixtures.json")));
    }

    // 【補足】フィクスチャの boot.context / boot.identity から、セッション分離のプロビジョン要求と
    // プロビジョン用シード（リース ID・世代・トークン等）を復元するヘルパー。
    public static RuntimeProvisionRequest request(Map<String, Object> fixture) {
        var boot = map(fixture.get("boot"));
        var context = map(boot.get("context"));
        return new RuntimeProvisionRequest(new RuntimeScope((String) context.get("tenantId"),
                (String) context.get("workspaceId"), (String) context.get("workspaceGeneration"),
                (String) context.get("mountRoot"), (String) context.get("capabilityDigest"), "session"),
                (String) map(boot.get("identity")).get("sessionId"), "kubernetes-workspace", (String) context.get("storageId"));
    }

    public static RuntimeProvisionSeed seed(Map<String, Object> fixture) {
        var context = map(map(fixture.get("boot")).get("context"));
        return new RuntimeProvisionSeed((String) context.get("provisionRequestId"), (String) context.get("runtimeInstanceId"),
                (String) context.get("runtimeIncarnation"), (String) context.get("leaseId"), BrokerValues.exactLong(context.get("epoch")),
                (String) context.get("token"));
    }

    // 【補足】Java で生成した boot・attestation 要求が TypeScript 側と完全一致し、attestation 応答（外側の CSI 部分と、
    // 内側の managed-context 部分の両方）を検証できることを確認する。この boot は汎用の ManagedCsiProtocol では受け付けない
    // （プロトコルの取り違え防止）。selects() は CSI ファイル退役用の要求だけを選び、通常のワークスペース要求は選ばない。
    @Test
    void sharesTheExactClosedTypeScriptBootAndBothAttestationContracts() throws Exception {
        var fixture = fixtures();
        var expected = map(fixture.get("boot"));
        var request = request(fixture);
        var boot = ManagedCsiFilesProtocol.boot(request, seed(fixture), map(expected.get("storage")));
        assertTrue(BrokerValues.sameJsonMap(expected, boot));
        assertTrue(BrokerValues.sameJsonMap(map(fixture.get("attestationRequest")), ManagedCsiFilesProtocol.attestationRequest(boot)));
        assertTrue(BrokerValues.sameJsonMap(map(fixture.get("attestationResponse")), ManagedCsiFilesProtocol.verifyAttestation(
                map(fixture.get("attestationResponse")), boot, map(fixture.get("expectedPod")))));
        var inner = ManagedCsiFilesProtocol.unwrapContext(request, map(fixture.get("contextAttestationResponse")));
        ManagedContextProtocol.verify(inner, ManagedContextProtocol.attestationResponse(map(boot.get("context"))));
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateBoot(boot));
        assertTrue(ManagedCsiFilesProtocol.selects(request));
        var ordinary = new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace"), null, "kubernetes-workspace", "storage");
        assertFalse(ManagedCsiFilesProtocol.selects(ordinary));
    }

    // 【補足】実行用 boot 版 5 の検証:
    // - 生成結果がフィクスチャと一致し、attestation 要求・検証は従来の契約のまま（広げていない）。
    // - authority の origin（Broker の接続元 URL）は validAuthorityOrigins だけ受理し、invalidAuthorityOrigins は拒否。
    // - authority が空・protocolVersion 2・余計な token 付き → 拒否。
    // - authority 付きで version=4、authority なしで version=5 → 拒否（版と内容の組み合わせが厳密）。
    @Test
    void sharesBoot5AndCanonicalAuthorityOriginsWithoutWideningBoot4OrAttestation() throws Exception {
        var fixture = fixtures();
        var expected = map(fixture.get("executionBoot5"));
        var boot = ManagedCsiFilesProtocol.boot(request(fixture), seed(fixture), map(expected.get("storage")), map(expected.get("authority")));
        assertTrue(BrokerValues.sameJsonMap(expected, boot));
        assertTrue(BrokerValues.sameJsonMap(map(fixture.get("attestationRequest")), ManagedCsiFilesProtocol.attestationRequest(boot)));
        ManagedCsiFilesProtocol.verifyAttestation(map(fixture.get("attestationResponse")), boot, map(fixture.get("expectedPod")));
        for (Object origin : (List<?>) fixture.get("validAuthorityOrigins")) {
            assertEquals(Map.of("protocolVersion", 1, "origin", origin), ManagedCsiFilesProtocol.authority((String) origin));
        }
        for (Object origin : (List<?>) fixture.get("invalidAuthorityOrigins")) {
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.authority((String) origin), (String) origin);
        }
        for (Map<String, Object> authority : List.<Map<String, Object>>of(Map.of(), Map.of("protocolVersion", 2, "origin", "https://broker.example"),
                Map.of("protocolVersion", 1, "origin", "https://broker.example", "token", "foreign"))) {
            var changed = new LinkedHashMap<>(boot);
            changed.put("authority", authority);
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.validateBoot(changed));
        }
        var changed = new LinkedHashMap<>(boot);
        changed.put("version", 4);
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.validateBoot(changed));
        changed.remove("authority");
        changed.put("version", 5);
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.validateBoot(changed));
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateBoot(boot));
    }

    // 【補足】退役確定用 boot 版 6 の検証: フィクスチャと一致し、どのキーが欠けても拒否。
    // finalization フィールドが不正な値（文字列違い・数値・配列）、version が 4/5/7（ダウングレード等）、
    // 余計な token の追加 → 拒否。汎用 ManagedCsiProtocol でも受け付けない。
    @Test
    void sharesFinalizationBoot6AndRejectsMissingCrossedOrDowngradedAuthority() throws Exception {
        var fixture = fixtures();
        var expected = map(fixture.get("finalizationBoot6"));
        var boot = ManagedCsiFilesProtocol.finalizationBoot(request(fixture), seed(fixture),
                map(expected.get("storage")), map(expected.get("authority")));
        assertTrue(BrokerValues.sameJsonMap(expected, boot));
        for (String key : boot.keySet()) {
            var changed = new LinkedHashMap<>(boot);
            changed.remove(key);
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.validateBoot(changed), key);
        }
        for (Object pin : List.of("foreign", 1, List.of(ManagedCsiFilesProtocol.FINALIZATION_FORMAT))) {
            var changed = new LinkedHashMap<>(boot);
            changed.put("finalization", pin);
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.validateBoot(changed));
        }
        for (int version : List.of(4, 5, 7)) {
            var changed = new LinkedHashMap<>(boot);
            changed.put("version", version);
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.validateBoot(changed));
        }
        var extra = new LinkedHashMap<>(boot);
        extra.put("token", "foreign");
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.validateBoot(extra));
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateBoot(boot));
    }

    // 【補足】通常 boot の identity（プロファイル・セッション ID・capability digest）の欠落・差し替え・余計なキーを拒否する。
    // また attestation 応答の identity が旧プロファイル（csi-files-retirement/1）や別セッションのものなら拒否
    // （古い/別のワーカーが応答した場合に誤って受け入れないため）。
    @Test
    void rejectsMissingExtraCrossedAndDowngradedIdentity() throws Exception {
        var fixture = fixtures();
        var boot = map(fixture.get("boot"));
        for (String key : boot.keySet()) {
            var changed = new LinkedHashMap<>(boot);
            changed.remove(key);
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.validateBoot(changed), key);
        }
        for (String field : List.of("profile", "sessionId", "capabilityDigest")) {
            var identity = new LinkedHashMap<>(map(boot.get("identity")));
            identity.put(field, "foreign");
            var changed = new LinkedHashMap<>(boot);
            changed.put("identity", identity);
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.validateBoot(changed));
        }
        var extra = new LinkedHashMap<>(boot);
        extra.put("token", "private");
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.validateBoot(extra));
        var reply = new LinkedHashMap<>(map(fixture.get("attestationResponse")));
        reply.put("identity", Map.of("profile", CsiFilesRetirementProfile.PROFILE,
                "sessionId", "d911c54f-ad76-420f-8c76-fb124c0ce623", "capabilityDigest", CsiFilesRetirementProfile.CAPABILITY_DIGEST));
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.verifyAttestation(reply, boot, map(fixture.get("expectedPod"))));
    }

    // 【補足】パーサーの検証: フィクスチャの invalidJson（重複キー等の曖昧な JSON）、不正 UTF-8、32 KiB 超（32769 バイト）を拒否。
    // 数値 0 は 0 のまま保たれる（null や欠落に化けない）ことも確認する。
    @Test
    void rejectsAmbiguousJsonAndPreservesNativeZeroCounters() throws Exception {
        for (Object text : (List<?>) fixtures().get("invalidJson")) {
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.parse(((String) text).getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        }
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.parse(new byte[] {(byte) 0xff}));
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiFilesProtocol.parse(new byte[32769]));
        assertEquals(0, ManagedCsiFilesProtocol.parse("{\"pendingStarts\":0}".getBytes(java.nio.charset.StandardCharsets.UTF_8)).get("pendingStarts"));
    }

    // 【補足】Object を Map<String, Object> に無検査キャストするヘルパー。Java のジェネリクスは実行時に型情報を持たない
    // （型消去）ため警告が出るので @SuppressWarnings で抑止している。
    @SuppressWarnings("unchecked")
    public static Map<String, Object> map(Object value) {
        return (Map<String, Object>) value;
    }
}
