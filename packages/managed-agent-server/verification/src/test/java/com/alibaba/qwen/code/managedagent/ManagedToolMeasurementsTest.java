package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedActivityDiagnostics;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedToolMeasurements;
import com.alibaba.qwen.code.runtimebroker.RuntimeToolMeasurements;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ツール実行の計測値（実行時間・ファイル編集の追加/削除行数など）を扱う
// contracts モジュールの ManagedToolMeasurements と、それを活動診断の集計に足し込む
// ManagedActivityDiagnostics の契約（contract）を検証する単体テスト。
// 計測値パケットの形式は TypeScript 側（packages/core/src/managed-runtime/contracts/）と共有しており、
// 同じフィクスチャ JSON（managed-tool-measurements-v1.fixtures.json）を Java 側でも読み込んで
// 「TS と Java が同じ入力に同じ判定・同じダイジェストを出す」ことを確かめる。
// 用語: model* はモデル（LLM）が提案した差分の行数、applied* は実際にファイルへ適用された差分の行数。
// 数値は JSON 上で精度が落ちないよう文字列（例: "2"）で保持される点に注意。
class ManagedToolMeasurementsTest {
    private final ObjectMapper json = new ObjectMapper();

    // 【補足】共有フィクスチャの各ケースについて次を検証する:
    //   1. valid=true のケースは requireMeasurements を通り、公開用に変換した executionDurationMs が
    //      null か数字のみの文字列になる。valid=false のケースは例外で拒否される（.as() は失敗時に出すケース名）。
    //   2. 正規化（canonical）した wire 形式の SHA-256 が TS 側で計算した resultDigest と一致する
    //      （UTF-8 バイト列の扱いが言語間で同じであることの確認）。
    //   3. matchesCommit は "tool.measured" イベントについて、操作名・executionCallId・ダイジェストが
    //      すべて一致し、かつイベントが 1 件だけのときに限り true を返す（重複コミットや取り違えの検出）。
    @Test
    void sharedPacketAndUtf8DigestContract() throws Exception {
        JsonNode fixture = json.readTree(Files.readString(Path.of("..", "..", "core", "src", "managed-runtime", "contracts", "managed-tool-measurements-v1.fixtures.json")));
        for (JsonNode sample : fixture.path("cases")) {
            if (sample.path("valid").asBoolean()) {
                ManagedToolMeasurements.requireMeasurements(sample.path("measurements"));
                ObjectNode evidence = fixture.path("evidence").deepCopy();
                evidence.set("measurements", sample.path("measurements"));
                JsonNode duration = ManagedToolMeasurements.publicMeasurements(evidence, 2).path("executionDurationMs");
                assertThat(duration.isNull() || duration.asText().matches("[0-9]+")).isTrue();
            } else {
                assertThatThrownBy(() -> ManagedToolMeasurements.requireMeasurements(sample.path("measurements")))
                        .as(sample.path("id").asText()).isInstanceOf(RuntimeException.class);
            }
        }
        ManagedToolMeasurements.requireEvidence(fixture.path("evidence"));
        assertThat(DigestUtils.sha256Hex(RuntimeToolMeasurements.canonical(fixture.path("wire"))))
                .isEqualTo(fixture.path("resultDigest").asText());
        ObjectNode payload = json.createObjectNode().put("executionCallId", "execution");
        payload.putObject("toolOutcomeRef").put("digest", "a".repeat(64));
        payload.putObject("measurementsRef").put("digest", "b".repeat(64));
        ObjectNode event = json.createObjectNode().put("kind", "tool.measured");
        event.set("payload", payload);
        String digest = ManagedToolMeasurements.commitDigest(payload);
        assertThat(ManagedActivityDiagnostics.matchesCommit(List.of(event), "recordToolMeasurements", "execution", digest)).isTrue();
        assertThat(ManagedActivityDiagnostics.matchesCommit(List.of(event), "recordToolMeasurements", "other", digest)).isFalse();
        assertThat(ManagedActivityDiagnostics.matchesCommit(List.of(event), "recordToolMeasurements", "execution", "c".repeat(64))).isFalse();
        assertThat(ManagedActivityDiagnostics.matchesCommit(List.of(event), "recordToolReceipt", "execution", digest)).isFalse();
        assertThat(ManagedActivityDiagnostics.matchesCommit(List.of(event, event), "recordToolMeasurements", "execution", digest)).isFalse();
    }

    // 【補足】modelProposal が "modified"（実行前に引数が書き換えられた）や "unknown"（元の提案か不明）の場合、
    // 「モデルが提案した行数」として数えるのは不正確なので、modelLines* を null にして availability を
    // "partial"（一部のみ計測）に落とすことを検証する。applied 側の行数は実測値なので残る。
    // 後半では contribute → availability で集計に足し込んだとき、modelDiffSamples が増えず
    // appliedDiffSamples だけが 1 になることも確認している。
    @Test
    void transformedOrUnprovenInputsDoNotClaimModelProposalLines() throws Exception {
        JsonNode fixture = json.readTree(Files.readString(Path.of("..", "..", "core", "src", "managed-runtime", "contracts", "managed-tool-measurements-v1.fixtures.json")));
        for (String proposal : List.of("modified", "unknown")) {
            ObjectNode evidence = fixture.path("evidence").deepCopy();
            evidence.put("modelProposal", proposal);
            ManagedToolMeasurements.requireEvidence(evidence);
            ObjectNode measured = ManagedToolMeasurements.publicMeasurements(evidence, 2);
            assertThat(measured.path("availability").asText()).isEqualTo("partial");
            assertThat(measured.path("file").path("modelLinesAdded").isNull()).isTrue();
            assertThat(measured.path("file").path("modelLinesRemoved").isNull()).isTrue();
            assertThat(measured.path("file").path("appliedLinesAdded").asText()).isEqualTo("2");
            ObjectNode metrics = json.createObjectNode().put("requested", "1");
            ObjectNode fact = json.createObjectNode();
            fact.set("measurements", measured);
            ManagedToolMeasurements.contribute(metrics, fact, 1);
            ManagedToolMeasurements.availability(metrics);
            assertThat(metrics.path("measurements").path("modelDiffSamples").asText()).isEqualTo("0");
            assertThat(metrics.path("measurements").path("appliedDiffSamples").asText()).isEqualTo("1");
            assertThat(metrics.path("measurements").path("availability").asText()).isEqualTo("partial");
        }
    }

    // 【補足】活動診断サマリー（ManagedActivityDiagnostics.summary）への差分加算の振る舞いを検証する。
    //   1. 計測値を持たない従来形式の事実（fact）だけなら、サマリー JSON に "measurements" キーを
    //      作らない（＝従来のバイト列をそのまま保つ。ダイジェスト互換性のため）。
    //   2. contribute(summary, before, after) は before を引いて after を足す差分更新なので、
    //      同じ内容で再適用しても集計値が変わらない（冪等）。
    //   3. merge(after, weaker, false) は、実行元の権限がない観測（executorAuthority=false）の error で
    //      既存の success を上書きせず、delivery="complete" のような新しい情報だけを取り込む。
    //   4. 平均の分母はリクエスト数（requested=2）ではなく計測サンプル数（executionDurationSamples=1）を使い、
    //      全件が計測済みでなければ availability は "partial" になる。
    //   5. 結果が不明（_measurementOutcomeKnown=false）な事実は、実行元権限ありの観測の success で上書きされる。
    @Test
    void lazyContributionKeepsLegacyBytesAndUsesSamplesRatherThanRequests() throws Exception {
        JsonNode fixture = json.readTree(Files.readString(Path.of("..", "..", "core", "src", "managed-runtime", "contracts", "managed-tool-measurements-v1.fixtures.json")));
        ObjectNode epoch = json.createObjectNode().put("epochId", "e").put("startEventId", "message:a");
        ObjectNode summary = ManagedActivityDiagnostics.summary(epoch, 1, 1000);
        ObjectNode call = json.createObjectNode().put("id", "call").put("name", "edit");
        ObjectNode before = ManagedActivityDiagnostics.request("tenant", "session", "a", 0, call, 1, 1000);
        before.put("toolKind", "builtin").put("execution", "error").put("delivery", "unavailable");
        before.putObject("file").put("operation", "edit").putNull("path").putNull("cwdRelative");
        ManagedActivityDiagnostics.contribute(summary, null, before);
        String legacy = summary.toString();
        ManagedActivityDiagnostics.contribute(summary, before, before.deepCopy());
        assertThat(summary.toString()).isEqualTo(legacy).doesNotContain("measurements");
        ObjectNode after = before.deepCopy().put("execution", "success").put("_measurementEvidenceDigest", "a".repeat(64)).put("_measurementOutcomeKnown", true);
        after.set("measurements", ManagedToolMeasurements.publicMeasurements(fixture.path("evidence"), 2));
        ManagedActivityDiagnostics.contribute(summary, before, after);
        JsonNode measured = summary.path("tools").path("measurements").deepCopy();
        assertThat(measured.path("executionDurationSamples").asText()).isEqualTo("1");
        assertThat(measured.path("executionDurationMs").asText()).isEqualTo("0");
        assertThat(measured.path("modelLinesAdded").asText()).isEqualTo("3");
        assertThat(measured.path("appliedLinesAdded").asText()).isEqualTo("2");
        ManagedActivityDiagnostics.contribute(summary, after, after.deepCopy());
        assertThat(summary.path("tools").path("measurements")).isEqualTo(measured);
        ObjectNode weaker = before.deepCopy().put("delivery", "complete");
        ObjectNode merged = ManagedActivityDiagnostics.merge(after, weaker, false);
        assertThat(merged.path("execution").asText()).isEqualTo("success");
        assertThat(merged.path("delivery").asText()).isEqualTo("complete");
        assertThat(merged.has("conflictingEvidence")).isFalse();
        ManagedActivityDiagnostics.contribute(summary, after, merged);
        ManagedActivityDiagnostics.contribute(summary, null, before.deepCopy().put("invocationId", "b".repeat(64)));
        assertThat(summary.path("tools").path("requested").asInt()).isEqualTo(2);
        assertThat(summary.path("tools").path("measurements").path("executionDurationSamples").asText()).isEqualTo("1");
        assertThat(summary.path("tools").path("measurements").path("availability").asText()).isEqualTo("partial");
        assertThat(summary.path("toolBuckets").get(0).path("metrics").has("measurements")).isFalse();
        ObjectNode unknown = after.deepCopy().put("execution", "error").put("_measurementOutcomeKnown", false);
        assertThat(ManagedActivityDiagnostics.merge(unknown, before.deepCopy().put("execution", "success"), true).path("execution").asText()).isEqualTo("success");
    }
}
