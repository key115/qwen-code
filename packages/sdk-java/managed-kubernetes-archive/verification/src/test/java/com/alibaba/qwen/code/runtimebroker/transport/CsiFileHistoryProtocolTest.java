package com.alibaba.qwen.code.runtimebroker.transport;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: CsiFileHistoryProtocol（contracts/.../transport/CsiFileHistoryProtocol.java）の単体テスト。
// CSI ファイル退役でワーカーが返す「ファイル履歴の観測結果（observation）」の検証規則を、TypeScript 側と共有する
// フィクスチャ packages/cli/src/serve/contracts/managed-csi-file-history-v1.fixtures.json で確認する言語間契約テスト。
class CsiFileHistoryProtocolTest {
    // 【補足】検証内容:
    // - valid の各観測（空の履歴や、前のファイル内容＝preimage を継承するケース）は observation() と response() の両方で受理。
    // - invalid の各観測（他人の証拠が混ざる等）は拒否。失敗時にはフィクスチャの name をメッセージに出して原因ケースを特定しやすくしている。
    // - operation() は、必須の preparationRef（準備済みファイル履歴への参照）を欠く prepare と、
    //   許可外のキー paths を持つ bind を拒否する（操作のキー集合は閉じている）。
    //   呼び出し側が対象パスを指定できると、記録にないファイルを履歴に紛れ込ませられるため【推測】。
    @Test
    void sharesEmptyAndInheritedPreimagePinsAndRejectsCrossedEvidence() throws Exception {
        var json = new ObjectMapper();
        var fixture = json.readTree(VerificationFixtures.moduleRoot().resolve("../cli/src/serve/contracts/managed-csi-file-history-v1.fixtures.json").toFile());
        String owner = fixture.path("request").path("identity").path("sessionId").textValue();
        for (var value : fixture.path("valid")) {
            assertDoesNotThrow(() -> CsiFileHistoryProtocol.observation(value.path("observation"), owner));
            Map<String, Object> expected = JsonCodec.parseObject(json.writeValueAsBytes(fixture.path("request")), "fixture");
            var response = new LinkedHashMap<>(expected);
            response.put("observation", JsonCodec.parseObject(json.writeValueAsBytes(value.path("observation")), "observation"));
            assertDoesNotThrow(() -> CsiFileHistoryProtocol.response(JsonCodec.encode(response), expected));
        }
        for (var value : fixture.path("invalid")) {
            assertThrows(RuntimeException.class, () -> CsiFileHistoryProtocol.observation(value.path("observation"), owner),
                    value.path("name").textValue());
        }
        assertThrows(RuntimeException.class, () -> CsiFileHistoryProtocol.operation(
                Map.of("kind", "csi-file-history", "version", 1, "action", "prepare")));
        assertThrows(RuntimeException.class, () -> CsiFileHistoryProtocol.operation(
                Map.of("kind", "csi-file-history", "version", 1, "action", "bind", "paths", java.util.List.of("caller.txt"))));
    }
}
