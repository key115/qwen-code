package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedToolStageRecords;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: 拡張レコード種別 "tool_stage"（通常のツール呼び出しの進行段階を表す
// レコード。受付→実行→確定のように版を重ねる）の検証ルールを、TypeScript 側と共有する
// フィクスチャ（packages/core/src/managed-runtime/contracts/managed-tool-stage-v1.fixtures.json）で
// Java 側でも再生（replay）して、両言語の判定が一致することを確認する契約テスト。
// 対象は ManagedExtensionProjection.RECORD_BODIES に登録された検証器と ManagedToolStageRecords。
class ManagedToolStageContractTest {
    // 【補足】フィクスチャの 3 区分を順に検証する:
    //   - valid: 検証を通り、通常ツールなのでタスク種別（taskKind）は null、レコード ID は toolStageId になる。
    //   - invalid: InvalidRecordException で拒否される（第 3 引数は失敗時に表示するケース名）。
    //   - successors: previous → next が正当な後継版（revision の進め方）かどうかの判定が期待値と一致する。
    // 最後に、先頭（受付）レコードだけが isStart と判定されること、確定済みレコードの resultRef
    // （結果リソースへの参照）を別物にすり替えた版は後継として認めないこと、同一内容の再送は認めることを確認する。
    @Test
    void replaysTheSharedOrdinaryToolPinAndRevisionCases() throws IOException {
        JsonNode fixtures = fixtures();
        var body = ManagedExtensionProjection.RECORD_BODIES.get("tool_stage");
        for (JsonNode fixture : fixtures.required("valid")) {
            JsonNode record = fixture.required("record");
            body.require().accept(record);
            assertNull(body.taskKindOf().apply(record));
            assertEquals(record.required("toolStageId").textValue(), body.recordId().apply(record));
        }
        for (JsonNode fixture : fixtures.required("invalid")) {
            assertThrows(InvalidRecordException.class,
                    () -> body.require().accept(fixture.required("record")), fixture.required("name").textValue());
        }
        for (JsonNode fixture : fixtures.required("successors")) {
            assertEquals(fixture.required("valid").booleanValue(),
                    body.isSuccessor().test(fixture.required("previous"), fixture.required("next")),
                    fixture.required("name").textValue());
        }
        JsonNode admitted = fixtures.required("valid").get(0).required("record");
        assertTrue(ManagedToolStageRecords.isStart(admitted));
        JsonNode settled = fixtures.required("valid").get(2).required("record");
        assertFalse(ManagedToolStageRecords.isStart(settled));
        var substituted = settled.deepCopy();
        ((com.fasterxml.jackson.databind.node.ObjectNode) substituted.get("resultRef")).put("resourceId", "other-result");
        assertFalse(ManagedToolStageRecords.isSuccessor(settled, substituted));
        assertTrue(ManagedToolStageRecords.isSuccessor(settled, settled));
    }

    // 【補足】テストの作業ディレクトリ（user.dir）は Maven の実行場所によって変わるため、
    // 最大 6 階層まで親ディレクトリをたどってリポジトリ直下の共有フィクスチャを探す。
    private static JsonNode fixtures() throws IOException {
        Path current = Path.of(System.getProperty("user.dir")).toAbsolutePath();
        for (int depth = 0; depth < 6 && current != null; depth++, current = current.getParent()) {
            Path candidate = current.resolve("packages/core/src/managed-runtime/contracts/managed-tool-stage-v1.fixtures.json");
            if (Files.isRegularFile(candidate)) {
                return new ObjectMapper().readTree(candidate.toFile());
            }
        }
        throw new AssertionError("Shared Managed tool stage fixtures are unavailable");
    }
}
