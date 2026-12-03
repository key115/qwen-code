package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: 「子の実行（child run）」レコードについて、TypeScript 側（packages/core）と
// Java 側（ManagedExtensionRecords / ManagedExtensionProjection）が同じ規則を使っているかを
// 共有フィクスチャ packages/core/src/managed-runtime/contracts/managed-child-run-record-v1.fixtures.json で
// 突き合わせる契約テスト。
// - child run には 2 系統ある: バックグラウンド Shell（kind=shell。タスク種別は background_shell）と、
//   子 Session（kind=child_agent / workflow 等。サブエージェントやワークフローとして起動される別 Session）。
// - キー一覧・固定キー（後続リビジョンで変えてはいけない項目）・終了理由（stopReason）の語彙を両言語で固定し、
//   片方だけ変更されたときに検出する。

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionProjection;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords.InvalidRecordException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ManagedChildRunRecordContractTest {
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】フィクスチャに書かれたキー一覧・固定キー一覧が期待値と完全一致すること、および
    // 状態（settled=正常終了 / failed=失敗 / cancelled=取消）ごとの許可された stopReason が
    // Java 側の定数 CHILD_STOP_REASONS / CHILD_AGENT_STOP_REASONS と一致することを確認する。
    // キーを追加・削除するときは、このテスト・TS 側・フィクスチャを同時に更新する必要がある（意図的なブレーキ）。
    @Test
    void pinsTheKeysAndStopReasonVocabulary() throws IOException {
        JsonNode fixtures = fixtures();
        assertEquals(List.of("commandRef", "exitCode", "exitSignal", "kind",
                "outputRef", "ownerScopeId", "run", "shellId",
                "startReceiptRef", "stopReason", "stopRequested"),
                jsonList(fixtures.required("keys")));
        assertEquals(List.of("commandRef", "kind", "ownerScopeId", "shellId"),
                jsonList(fixtures.required("fixedKeys")));
        JsonNode reasons = fixtures.required("stopReasons");
        for (String state : List.of("settled", "failed", "cancelled")) {
            assertEquals(ManagedExtensionRecords.CHILD_STOP_REASONS.get(state),
                    jsonList(reasons.required(state)), state);
        }
        assertEquals(List.of("childRunId", "childSessionId", "completion",
                "depth", "inputRef", "kind", "ownerScopeId",
                "predecessorChildRunId", "resultRef", "resultVersion",
                "rootSessionId", "run", "stopReason", "stopRequested",
                "terminalReceiptRef", "workingDirectory", "workspaceMode"),
                jsonList(fixtures.required("childAgentKeys")));
        assertEquals(List.of("childRunId", "completion", "depth", "inputRef",
                "kind", "ownerScopeId", "predecessorChildRunId",
                "rootSessionId", "workingDirectory", "workspaceMode"),
                jsonList(fixtures.required("childAgentFixedKeys")));
        JsonNode agentReasons = fixtures.required("childAgentStopReasons");
        for (String state : List.of("settled", "failed", "cancelled")) {
            assertEquals(ManagedExtensionRecords.CHILD_AGENT_STOP_REASONS
                    .get(state), jsonList(agentReasons.required(state)), state);
        }
    }

    // 【補足】JSON 配列（文字列要素）を Java の List<String> に変換する補助メソッド。List.equals で順序込みで比較できるようにする。
    private static List<String> jsonList(JsonNode node) {
        List<String> values = new java.util.ArrayList<>();
        node.forEach(each -> values.add(each.textValue()));
        return values;
    }

    // 【補足】cases の各ケースを検証する。テンプレート名はケースの template（無ければ domain）で選び、
    // patch を重ねてレコードを作る。有効ケースは (1) タスク種別の投影 (2) require() の成功、
    // 無効ケースは require() が例外を投げ、そのメッセージにフィクスチャの error 文字列が含まれること、
    // 最後に isStart() の期待値を確認する。
    @Test
    void validatesTheSharedRecordsAndStarts() throws IOException {
        JsonNode fixtures = fixtures();
        for (JsonNode fixture : fixtures.get("cases")) {
            String domain = fixture.get("domain").textValue();
            String template = fixture.hasNonNull("template")
                    ? fixture.get("template").textValue() : domain;
            String id = fixture.get("id").textValue();
            var body = ManagedExtensionProjection.RECORD_BODIES.get(domain);
            JsonNode base = java.util.Objects.requireNonNull(
                    fixtures.get("templates").get(template),
                    () -> "case " + id + " names an unknown template");
            JsonNode record = merge(base, fixture.get("patch"));
            // The kind the merged record carries decides the task kind, so
            // each valid case pins its own mapping: a Shell projects
            // background_shell, a child Session kind its own name.
            // 統合したレコードの種別がタスク種別を決めるため、有効ケースごとに対応を確認する。Shell は
            // background_shell、子セッションの各種別は自身の名前に投影される。
            if (fixture.get("valid").booleanValue()) {
                String kind = record.get("kind").textValue();
                assertEquals("shell".equals(kind) ? "background_shell" : kind,
                        body.taskKindOf().apply(record), id);
            }
            if (fixture.get("valid").booleanValue()) {
                body.require().accept(record);
            } else {
                InvalidRecordException refused = assertThrows(InvalidRecordException.class,
                        () -> body.require().accept(record), id);
                // Every invalid case names the clause that must refuse it,
                // so a masked guard can never slip a fixture green.
                // 各無効ケースは拒否すべき検査項目を指定する。別の検査が先に拒否して、本来のガードの不備を
                // 見逃すことを防ぐ。
                assertTrue(refused.getMessage().contains(fixture.get("error").textValue()),
                        id + ": " + refused.getMessage());
            }
            assertEquals(fixture.get("start").booleanValue(), body.isStart().test(record), id);
        }
    }

    // 【補足】successors の各ケース: before → after のリビジョン遷移が isSuccessor() で許可／拒否されるかを確認する。
    // 例えば固定キー（kind や shellId など）を途中で書き換える遷移は拒否されるべき。
    @Test
    void validatesTheSharedSuccessors() throws IOException {
        JsonNode fixtures = fixtures();
        for (JsonNode fixture : fixtures.get("successors")) {
            String domain = fixture.get("domain").textValue();
            String template = fixture.hasNonNull("template")
                    ? fixture.get("template").textValue() : domain;
            JsonNode base = java.util.Objects.requireNonNull(
                    fixtures.get("templates").get(template),
                    () -> "successor " + fixture.get("id").textValue()
                            + " names an unknown template");
            assertEquals(fixture.get("valid").booleanValue(),
                    ManagedExtensionProjection.RECORD_BODIES.get(domain).isSuccessor().test(
                            merge(base, fixture.get("before")), merge(base, fixture.get("after"))),
                    fixture.get("id").textValue());
        }
    }

    // 【補足】isChildSessionRun(): kind が子 Session 系（child_agent / workflow）なら true、Shell 系の child_run なら false。
    // 一覧に無い kind（unregistered）は子 Session 扱いにならず、childRunTaskKind() は InvalidRecordException で
    // 拒否されることも確認する（未知の種別を黙ってタスクとして扱わないため）。
    @Test
    void classifiesEachChildSessionKindByName() throws IOException {
        JsonNode templates = fixtures().get("templates");
        assertTrue(ManagedExtensionRecords.isChildSessionRun(
                templates.get("child_agent")));
        assertTrue(ManagedExtensionRecords.isChildSessionRun(
                templates.get("workflow")));
        assertFalse(ManagedExtensionRecords.isChildSessionRun(
                templates.get("child_run")));
        // The validator refuses any other kind before these run; past it, an
        // unlisted kind still joins no child Session rule and projects no
        // task kind by default.
        // これらの処理より先に、バリデーターがほかの種別をすべて拒否する。それでも一覧にない種別が通った
        // 場合は該当する子セッション規則がなく、デフォルトではタスク種別を投影しない。
        ObjectNode unlisted = templates.get("child_agent").deepCopy();
        unlisted.put("kind", "unregistered");
        assertFalse(ManagedExtensionRecords.isChildSessionRun(unlisted));
        assertThrows(InvalidRecordException.class,
                () -> ManagedExtensionRecords.childRunTaskKind(unlisted));
    }

    // 【補足】カレントディレクトリから親へさかのぼり、リポジトリ内の共有フィクスチャを探して読み込む。
    static JsonNode fixtures() throws IOException {
        Path directory = Path.of("").toAbsolutePath();
        while (directory != null) {
            Path path = directory.resolve("packages/core/src/managed-runtime/contracts/managed-child-run-record-v1.fixtures.json");
            if (Files.exists(path)) {
                return JSON.readTree(Files.readString(path));
            }
            directory = directory.getParent();
        }
        throw new IOException("Child run contract fixtures not found");
    }

    // 【補足】base を複製して patch を深くマージする（オブジェクトは再帰、他の値は置換）。
    static JsonNode merge(JsonNode base, JsonNode patch) {
        ObjectNode value = base == null || !base.isObject() ? JSON.createObjectNode() : base.deepCopy();
        patch.fields().forEachRemaining(entry -> value.set(entry.getKey(), entry.getValue().isObject()
                ? merge(value.get(entry.getKey()), entry.getValue()) : entry.getValue().deepCopy()));
        return value;
    }
}
