package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: CsiNativeReadbackProtocol（contracts/.../transport/CsiNativeReadbackProtocol.java）の単体テスト。
// このプロトコルは、ネイティブ CSI セッションのツール実行に関して Broker がワーカーへ「読み戻し（readback）」を求める要求と、
// ワーカーが返す証拠（evidence: grant・intent・checkpoint 参照など）付き応答の形式を定める。
// フィクスチャ packages/cli/src/serve/contracts/managed-csi-native-readback-v1.fixtures.json は TypeScript 側と共有され、
// valid / invalid / invalidJson / intentLocatorCases / checkpointSizeCases の各ケース群を持つ（言語間契約テスト）。
// executionResult() は他のテスト（CsiNativeActivationProof 系など）からも使えるよう public にしてある【推測】。
public class CsiNativeReadbackProtocolTest {
    // 【補足】3 種の操作（prepare・execute・execute-read-only 等）すべてについて:
    // 1. valid の要求/応答が受理され、要求・応答のどのキーが欠けても拒否される（キー集合が閉じている）。
    // 2. execute 系では、intentLocatorCases の各ケース（intent の位置指定と、任意で認可の revision/sequence）を
    //    応答の grant/head/evidence に反映し、accepted=true のものだけ受理されることを確認する。
    // 3. intent 内の重複キー（"revision" が 2 回）と、旧形式の intentRef（intent の代わりにリソース参照）を拒否。
    // 4. invalid の応答、invalidJson の要求、16 KiB 超（16385 バイト）や不正 UTF-8 の要求を拒否。
    @Test
    void sharesAllThreeClosedActionsAndTheNullablePreparedRule() throws Exception {
        var fixture = JsonCodec.parseObject(Files.readAllBytes(VerificationFixtures.moduleRoot().resolve("../cli/src/serve/contracts/managed-csi-native-readback-v1.fixtures.json")), "shared fixture");
        for (Object candidate : (List<?>) fixture.get("valid")) {
            var value = ManagedCsiFilesProtocolTest.map(candidate);
            var request = CsiNativeReadbackProtocol.request(JsonCodec.encode(ManagedCsiFilesProtocolTest.map(value.get("request"))));
            var response = ManagedCsiFilesProtocolTest.map(value.get("response"));
            assertTrue(BrokerValues.sameJsonMap(response, CsiNativeReadbackProtocol.response(JsonCodec.encode(response), request)));
            for (String field : request.keySet()) {
                var missing = new LinkedHashMap<>(request);
                missing.remove(field);
                assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.request(missing), field);
            }
            for (String field : response.keySet()) {
                var missing = new LinkedHashMap<>(response);
                missing.remove(field);
                assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.response(missing, request), field);
            }
            if ("execute".equals(value.get("name")) || "execute-read-only".equals(value.get("name"))) {
                for (Object locatorCandidate : (List<?>) fixture.get("intentLocatorCases")) {
                    var locator = ManagedCsiFilesProtocolTest.map(locatorCandidate);
                    var changed = new LinkedHashMap<>(response);
                    var evidence = new LinkedHashMap<>(ManagedCsiFilesProtocolTest.map(changed.get("evidence")));
                    var grant = new LinkedHashMap<>(ManagedCsiFilesProtocolTest.map(evidence.get("grant")));
                    grant.put("intent", locator.get("intent"));
                    if (locator.containsKey("authorization")) {
                        var authorization = ManagedCsiFilesProtocolTest.map(locator.get("authorization"));
                        var head = new LinkedHashMap<>(ManagedCsiFilesProtocolTest.map(changed.get("head")));
                        head.put("revision", authorization.get("revision"));
                        head.put("sequence", authorization.get("sequence"));
                        changed.put("head", head);
                        for (var target : List.of(evidence, grant)) {
                            target.put("authorizationRevision", authorization.get("revision"));
                            target.put("authorizationSequence", authorization.get("sequence"));
                        }
                    }
                    evidence.put("grant", grant);
                    changed.put("evidence", evidence);
                    if (Boolean.TRUE.equals(locator.get("accepted"))) {
                        assertTrue(BrokerValues.sameJsonMap(changed, CsiNativeReadbackProtocol.response(changed, request)),
                                (String) locator.get("name"));
                    } else {
                        assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.response(changed, request),
                                (String) locator.get("name"));
                    }
                }
                String duplicate = new String(JsonCodec.encode(response), StandardCharsets.UTF_8)
                        .replace("\"intent\":{\"revision\":7,", "\"intent\":{\"revision\":1,\"revision\":7,");
                assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.response(
                        duplicate.getBytes(StandardCharsets.UTF_8), request));
                var legacy = new LinkedHashMap<>(response);
                var evidence = new LinkedHashMap<>(ManagedCsiFilesProtocolTest.map(response.get("evidence")));
                var grant = new LinkedHashMap<>(ManagedCsiFilesProtocolTest.map(evidence.get("grant")));
                grant.put("intentRef", Map.of("resourceId", "original-intent", "kind", "managed-tool-intent",
                        "schemaVersion", 1, "byteLength", 22,
                        "digest", "f8d4c77bfb170cfd9be5653febe0c3c23781492dc0c3c1936df6b3b8aa2f47ac"));
                grant.remove("intent");
                evidence.put("grant", grant);
                legacy.put("evidence", evidence);
                assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.response(legacy, request));
            }
        }
        for (Object candidate : (List<?>) fixture.get("invalid")) {
            var value = ManagedCsiFilesProtocolTest.map(candidate);
            assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.response(
                    ManagedCsiFilesProtocolTest.map(value.get("response")), CsiNativeReadbackProtocol.request(
                            ManagedCsiFilesProtocolTest.map(value.get("request")))), (String) value.get("name"));
        }
        for (Object candidate : (List<?>) fixture.get("invalidJson")) {
            assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.request(
                    ((String) candidate).getBytes(StandardCharsets.UTF_8)));
        }
        assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.request(new byte[16385]));
        assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.request(new byte[] {(byte) 0xff}));
    }
    // 【補足】execute-read-only の実行結果（executeResult）の検証:
    // - 小さい結果、マルチバイト文字（"中" × 25,000）、上限 EXECUTION_RESULT_LIMIT ちょうどの結果は受理。
    // - 上限 + 1 バイトは、応答全体が EXECUTION_RESPONSE_LIMIT 未満でも拒否（結果部分そのものの上限で判定している）。
    // - subject（どの実行に対する結果か）が要求と異なる応答は拒否。
    @Test
    void acceptsWorkerSizedUnicodeResultsAndRejectsAnOverLimitBodyOrForeignSubject() throws Exception {
        var fixture = JsonCodec.parseObject(Files.readAllBytes(VerificationFixtures.moduleRoot().resolve("../cli/src/serve/contracts/managed-csi-native-readback-v1.fixtures.json")), "fixture");
        var value = ((List<?>) fixture.get("valid")).stream().map(ManagedCsiFilesProtocolTest::map)
                .filter(row -> "execute-read-only".equals(row.get("name"))).findFirst().orElseThrow();
        var request = CsiNativeReadbackProtocol.request(ManagedCsiFilesProtocolTest.map(value.get("request")));
        int overhead = JsonCodec.encode(executionResult("")).length;
        for (String text : List.of("small", "中".repeat(25000), "x".repeat(CsiNativeReadbackProtocol.EXECUTION_RESULT_LIMIT - overhead))) {
            var response = new LinkedHashMap<>(request);
            response.put("state", "settled");
            response.put("result", executionResult(text));
            assertTrue(BrokerValues.sameJsonMap(executionResult(text), CsiNativeReadbackProtocol.executeResult(JsonCodec.encode(response), request)));
        }
        var response = new LinkedHashMap<>(request);
        response.put("state", "settled");
        response.put("result", executionResult("x".repeat(CsiNativeReadbackProtocol.EXECUTION_RESULT_LIMIT - overhead + 1)));
        assertTrue(JsonCodec.encode(response).length < CsiNativeReadbackProtocol.EXECUTION_RESPONSE_LIMIT);
        assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.executeResult(JsonCodec.encode(response), request));
        response.put("result", executionResult("small"));
        response.put("subject", "foreign-execution");
        assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.executeResult(JsonCodec.encode(response), request));
    }

    // 【補足】checkpoint 参照には専用の（大きめの）サイズ上限を適用し、checkpointSizeCases の valid フラグどおりに受理/拒否される。
    // 一方、通常のリソース参照（prepare 要求の subject）の上限は 64 KiB のまま広がっていない（65536 は可、65537 は不可）ことを確認する。
    @Test
    void appliesTheCheckpointReaderLimitWithoutWideningOrdinaryReferences() throws Exception {
        var fixture = JsonCodec.parseObject(Files.readAllBytes(VerificationFixtures.moduleRoot().resolve("../cli/src/serve/contracts/managed-csi-native-readback-v1.fixtures.json")), "fixture");
        var valid = ((List<?>) fixture.get("valid")).stream().map(ManagedCsiFilesProtocolTest::map).toList();
        var execute = valid.stream().filter(row -> "execute".equals(row.get("name"))).findFirst().orElseThrow();
        var request = CsiNativeReadbackProtocol.request(ManagedCsiFilesProtocolTest.map(execute.get("request")));
        for (Object candidate : (List<?>) fixture.get("checkpointSizeCases")) {
            var size = ManagedCsiFilesProtocolTest.map(candidate);
            var response = new LinkedHashMap<>(ManagedCsiFilesProtocolTest.map(execute.get("response")));
            var evidence = new LinkedHashMap<>(ManagedCsiFilesProtocolTest.map(response.get("evidence")));
            var grant = new LinkedHashMap<>(ManagedCsiFilesProtocolTest.map(evidence.get("grant")));
            var checkpoint = new LinkedHashMap<>(ManagedCsiFilesProtocolTest.map(grant.get("checkpointRef")));
            checkpoint.put("byteLength", size.get("byteLength"));
            grant.put("checkpointRef", checkpoint);
            evidence.put("grant", grant);
            response.put("evidence", evidence);
            if (Boolean.TRUE.equals(size.get("valid"))) {
                assertTrue(BrokerValues.sameJsonMap(response, CsiNativeReadbackProtocol.response(response, request)));
            } else {
                assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.response(response, request));
            }
        }
        var prepare = valid.stream().filter(row -> "prepare".equals(row.get("name"))).findFirst().orElseThrow();
        for (int bytes : List.of(65536, 65537)) {
            var ordinary = new LinkedHashMap<>(ManagedCsiFilesProtocolTest.map(prepare.get("request")));
            var subject = new LinkedHashMap<>(ManagedCsiFilesProtocolTest.map(ordinary.get("subject")));
            subject.put("byteLength", bytes);
            ordinary.put("subject", subject);
            if (bytes == 65536) {
                assertTrue(BrokerValues.sameJsonMap(ordinary, CsiNativeReadbackProtocol.request(ordinary)));
            } else {
                assertThrows(IllegalArgumentException.class, () -> CsiNativeReadbackProtocol.request(ordinary));
            }
        }
    }

    // 【補足】成功ステータスと 1 つのテキストパートを持つ実行結果エンベロープを作るヘルパー。
    public static Map<String, Object> executionResult(String text) {
        return Map.of("executionStatus", "success", "responseParts", List.of(Map.of("text", text)));
    }
}
