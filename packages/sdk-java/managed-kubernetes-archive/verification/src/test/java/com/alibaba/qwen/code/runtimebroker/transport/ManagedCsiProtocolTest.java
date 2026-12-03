package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import org.junit.jupiter.api.Test;

import java.nio.file.Files;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: ManagedCsiProtocol（contracts/.../transport/ManagedCsiProtocol.java、プロトコル名 managed-csi/1）の
// 言語間契約テスト。ACK Disk（Alibaba Cloud の CSI ディスク）をマウントした Runtime Pod 用の起動情報（boot）と
// attestation 要求/応答の検証規則が、TypeScript 側と同じフィクスチャ
// packages/cli/src/serve/contracts/managed-csi-v1.fixtures.json の全ケースで一致することを確認する。
// ケース数を固定値で数えているのは、フィクスチャが読み込めず 0 件で素通りする事故や、ケースの追加漏れに気付くため。
class ManagedCsiProtocolTest {
    // 【補足】boot 文書の検証（69 ケース）。valid なものは ManagedCsiProtocol では受理され、
    // 素の managed-context/1 の boot としては拒否される（CSI 拡張付きの文書を通常の文書と取り違えない）。
    // invalid なものは常に同じ汎用メッセージで拒否される（どの項目が悪いかを外部に漏らさない設計）【推測】。
    @Test
    void replaysTheSameClosedEnvelopeAndIndependentPhysicalKeyFixturesAsTypescript() throws Exception {
        var path = VerificationFixtures.moduleRoot().resolve("../cli/src/serve/contracts/managed-csi-v1.fixtures.json");
        var fixtures = ManagedContextProtocol.parse(Files.readAllBytes(path));
        assertEquals(ManagedCsiProtocol.PROTOCOL, fixtures.get("managedCsi"));
        assertEquals(ManagedCsiProtocol.ATTEST_PATH, fixtures.get("attestPath"));
        int cases = 0;
        for (Object item : (Iterable<?>) fixtures.get("bootCases")) {
            var fixture = map(item);
            var boot = map(fixture.get("boot"));
            String id = (String) fixture.get("id");
            if (Boolean.TRUE.equals(fixture.get("valid"))) {
                assertDoesNotThrow(() -> ManagedCsiProtocol.validateBoot(boot), id);
                assertThrows(IllegalArgumentException.class, () -> ManagedContextProtocol.validateBoot(boot), id);
            } else {
                var failure = assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateBoot(boot), id);
                assertEquals("Managed CSI boot document is invalid.", failure.getMessage(), id);
            }
            cases++;
        }
        assertEquals(69, cases);
    }

    // 【補足】Object を Map に無検査キャストするヘルパー（型消去による警告を @SuppressWarnings で抑止）。
    @SuppressWarnings("unchecked")
    private static Map<String, Object> map(Object value) {
        return (Map<String, Object>) value;
    }

    // 【補足】attestation の検証: 生成した要求がフィクスチャと一致し、requestCases（16 件）と responseCases（110 件）の
    // valid/invalid 判定が TypeScript 側と一致することを確認する。valid な応答は改変なしでそのまま返される。
    // 応答には予約（reservation）とマウントのレシートが含まれ、managed-context 側の記録形式は拡張しない。
    @Test
    void verifiesIndependentReservationAndMountReceiptsWithoutExtendingContextRecords() throws Exception {
        var fixtures = ManagedContextProtocol.parse(Files.readAllBytes(
                VerificationFixtures.moduleRoot().resolve("../cli/src/serve/contracts/managed-csi-v1.fixtures.json")));
        var boot = map(fixtures.get("boot"));
        var pod = map(fixtures.get("expectedPod"));
        assertEquals(fixtures.get("attestationRequest"), ManagedCsiProtocol.attestationRequest(boot));
        int requests = 0;
        for (Object item : (Iterable<?>) fixtures.get("requestCases")) {
            var fixture = map(item);
            var request = map(fixture.get("request"));
            String id = (String) fixture.get("id");
            if (Boolean.TRUE.equals(fixture.get("valid"))) {
                assertDoesNotThrow(() -> ManagedCsiProtocol.validateAttestationRequest(request, boot), id);
            } else {
                assertEquals("Managed CSI attestation request is invalid.", assertThrows(IllegalArgumentException.class,
                        () -> ManagedCsiProtocol.validateAttestationRequest(request, boot), id).getMessage());
            }
            requests++;
        }
        int responses = 0;
        for (Object item : (Iterable<?>) fixtures.get("responseCases")) {
            var fixture = map(item);
            var response = map(fixture.get("response"));
            String id = (String) fixture.get("id");
            if (Boolean.TRUE.equals(fixture.get("valid"))) {
                assertEquals(response, ManagedCsiProtocol.verifyAttestation(response, boot, pod), id);
            } else {
                assertEquals("Managed CSI attestation response is invalid.", assertThrows(IllegalArgumentException.class,
                        () -> ManagedCsiProtocol.verifyAttestation(response, boot, pod), id).getMessage());
            }
            responses++;
        }
        assertEquals(16, requests);
        assertEquals(110, responses);
    }
}
