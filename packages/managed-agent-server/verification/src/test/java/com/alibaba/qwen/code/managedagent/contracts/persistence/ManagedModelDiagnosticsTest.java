package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;

// 【補足】このファイルの役割: ManagedModelDiagnostics.requireBody()（contracts/persistence）による
// モデル統計（トークン使用量、コンテキスト内訳、出力トークン予算など）レコードの検証をテストする。
// この統計は TypeScript 側（packages/core/src/managed-runtime）が生成して Java サーバー側が保存するため、
// 両言語で同じ検証規則になるよう、共通のフィクスチャファイル
// packages/core/src/managed-runtime/contracts/managed-model-statistics-v1.fixtures.json を使っている。
// 数値は JavaScript の安全な整数（0 〜 2^53-1）の範囲の整数でなければならない点を重点的に確認する。
class ManagedModelDiagnosticsTest {
    private final ObjectMapper json = new ObjectMapper();

    // 【補足】TypeScript 側と共有するフィクスチャの valid は全件受理、invalid は全件拒否されることを検証する。
    // 生成側（Hosted の producer）と保存側で検証規則がずれていないことを保証するためのテスト。
    @Test
    void sharesTheHostedProducerFixtures() throws Exception {
        var fixtures = json.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v1.fixtures.json").toFile());
        for (var value : fixtures.get("valid")) {
            assertDoesNotThrow(() -> ManagedModelDiagnostics.requireBody(value.get("kind").asText(), value.get("body")),
                    value.get("name").asText());
        }
        for (var value : fixtures.get("invalid")) {
            assertThatThrownBy(() -> ManagedModelDiagnostics.requireBody(value.get("kind").asText(), value.get("body")))
                    .as(value.get("name").asText()).isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
        }
    }

    // 【補足】未知のフィールド（legacyModels）や、件数上限を超える recent 配列（null を 21 件追加）を拒否することを検証する。
    // サイズが際限なく増えるデータを保存しないための制約。
    @Test
    void rejectsUnboundedCollectionsAndUnknownFields() throws Exception {
        var fixtures = json.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v1.fixtures.json").toFile());
        ObjectNode body = fixtures.get("valid").get(0).get("body").deepCopy();
        body.withObject("/statistics").put("legacyModels", "unbounded");
        assertThatThrownBy(() -> ManagedModelDiagnostics.requireBody(ManagedModelDiagnostics.MAIN_KIND, body))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
        body.withObject("/statistics").remove("legacyModels");
        var recent = body.withObject("/statistics").withArray("recent");
        for (int index = 0; index < 21; index++) {
            recent.addNull();
        }
        assertThatThrownBy(() -> ManagedModelDiagnostics.requireBody(ManagedModelDiagnostics.MAIN_KIND, body))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
    }

    // 【補足】カウンタ類（トークン数、予算など）は「整数値を表す JSON 数値」なら表記を問わず受理することを検証する。
    // JavaScript は整数と小数を区別しないため 1.0 や 1e3 のような表記が来得る。上限は 2^53-1。
    @ParameterizedTest
    @ValueSource(strings = {"0", "0.0", "1.0", "1e3", "9007199254740990", "9007199254740991", "9007199254740991.0"})
    void acceptsSafeCountersAndIntegralJsonNumbers(String value) throws Exception {
        ObjectNode body = mainBody();
        body.withObject("/statistics").set("rawOutputTokensTotal", json.readTree(value));
        body.withObject("/statistics/totals/tokens").set("prompt", json.readTree(value));
        body.withObject("/context").set("inputTokens", json.readTree(value));
        body.withObject("/context/breakdown").set("messages", json.readTree(value));
        ObjectNode budget = body.putObject("budget").put("sessionId", "session-1").put("promptId", "turn-1");
        budget.set("budget", json.readTree(value));
        budget.set("outputTokensAtTurnStart", json.readTree(value));
        assertDoesNotThrow(() -> ManagedModelDiagnostics.requireBody(ManagedModelDiagnostics.MAIN_KIND, body));
    }

    // 【補足】スナップショットのリビジョン（snapshotRevision）は 1 から安全な整数の最大値まで全範囲を受理することを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"1", "1.0", "9007199254740990", "9007199254740991", "9007199254740991.0"})
    void acceptsTheFullSafeSnapshotRevisionRange(String value) throws Exception {
        ObjectNode body = mainBody();
        body.withObject("/statistics").set("snapshotRevision", json.readTree(value));
        assertDoesNotThrow(() -> ManagedModelDiagnostics.requireBody(ManagedModelDiagnostics.MAIN_KIND, body));
    }

    // 【補足】observedAt（観測時刻）と snapshotRevision に、負数・小数・2^53 以上・巨大値（1e400）・文字列・null を
    // 入れると拒否されることを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"-1", "1.5", "9007199254740992", "1e400", "\"1\"", "null"})
    void rejectsUnsafeCountersAndSnapshotRevisions(String value) throws Exception {
        for (String field : List.of("observedAt", "snapshotRevision")) {
            ObjectNode body = mainBody();
            body.withObject("/statistics").set(field, json.readTree(value));
            assertThatThrownBy(() -> ManagedModelDiagnostics.requireBody(ManagedModelDiagnostics.MAIN_KIND, body))
                    .as(field).isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
        }
    }

    // 【補足】生の出力トークン累計（rawOutputTokensTotal）と、予算情報のターン開始時点の出力トークン数
    // （outputTokensAtTurnStart）に不正値を入れると、それぞれ拒否されることを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"-1", "9007199254740992", "1e400", "\"1\"", "null"})
    void rejectsInvalidRawOutputValues(String value) throws Exception {
        ObjectNode body = mainBody();
        body.withObject("/statistics").set("rawOutputTokensTotal", json.readTree(value));
        assertThatThrownBy(() -> ManagedModelDiagnostics.requireBody(ManagedModelDiagnostics.MAIN_KIND, body))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
        body.withObject("/statistics").put("rawOutputTokensTotal", 0);
        ObjectNode budget = body.putObject("budget").put("sessionId", "session-1").put("promptId", "turn-1").putNull("budget");
        budget.set("outputTokensAtTurnStart", json.readTree(value));
        assertThatThrownBy(() -> ManagedModelDiagnostics.requireBody(ManagedModelDiagnostics.MAIN_KIND, body))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
    }

    // 【補足】設定された出力トークン予算（budget）に小数（1.5）は使えないことを検証する。
    @Test
    void theConfiguredBudgetStillRequiresAnInteger() throws Exception {
        ObjectNode body = mainBody();
        body.putObject("budget").put("sessionId", "session-1").put("promptId", "turn-1")
                .put("budget", 1.5).put("outputTokensAtTurnStart", 0.5);
        assertThatThrownBy(() -> ManagedModelDiagnostics.requireBody(ManagedModelDiagnostics.MAIN_KIND, body))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
    }

    // 【補足】snapshotRevision は 1 始まりで、0 は不正であることを検証する（カウンタ類は 0 を許すのと対照的）。
    @Test
    void zeroIsNotASnapshotRevision() throws Exception {
        ObjectNode body = mainBody();
        body.withObject("/statistics").put("snapshotRevision", 0);
        assertThatThrownBy(() -> ManagedModelDiagnostics.requireBody(ManagedModelDiagnostics.MAIN_KIND, body))
                .isInstanceOf(ManagedExtensionRecords.InvalidRecordException.class);
    }

    // 【補足】共有フィクスチャの valid 先頭の本文（妥当な MAIN_KIND の統計）を深いコピーで返す。各テストはこれを一部だけ壊して使う。
    private ObjectNode mainBody() throws Exception {
        return json.readTree(VerificationFixtures.moduleRoot()
                .resolve("../core/src/managed-runtime/contracts/managed-model-statistics-v1.fixtures.json").toFile())
                .get("valid").get(0).get("body").deepCopy();
    }
}
