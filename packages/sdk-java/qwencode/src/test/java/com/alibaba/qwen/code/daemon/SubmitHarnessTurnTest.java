package com.alibaba.qwen.code.daemon;

import org.junit.jupiter.api.Test;

import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: ホスト型ハーネスへ 1 ターン分のプロンプトを送る要求 SubmitHarnessTurn の
// 組み立て（Builder）を検証するテスト。主に承認モードのスナップショット approvalSelection（モード・リビジョン・
// plan モード・権限ルール）、イベント配送方式 eventDelivery、ペイロード digest（改ざん・重複検出用ハッシュ）の
// 送信形式と入力検証を確認する。
class SubmitHarnessTurnTest {
    // 【補足】各テスト共通の、必須項目（セッション参照・promptId・本文・digest）を埋めた Builder を返すヘルパー。
    private SubmitHarnessTurn.Builder turn() {
        return SubmitHarnessTurn.builder().session(new HarnessSessionRef("22222222-2222-4222-8222-222222222222",
                "client", "11111111-1111-4111-8111-111111111111", "/control", null, null, null))
                .promptId("33333333-3333-4333-8333-333333333333").addText("plan this")
                .payloadDigest(SubmitHarnessTurn.computePayloadDigest(List.of(Map.of("type", "text", "text", "plan this"))));
    }

    // 【補足】planMode=false のときは従来どおり {mode, revision} のみを送り（旧デーモンとの互換）、
    // true のときだけ planMode キーを付けることを検証する。plan を有効にするには revision >= 1 が必要。
    @Test
    void preservesLegacyWireShapeAndExplicitlyCarriesOnlyEnabledPlanSnapshots() {
        assertEquals(Map.of("mode", "yolo", "revision", 1L), turn().approvalSelection("yolo", 1).build().getApprovalSelection());
        assertEquals(Map.of("mode", "yolo", "revision", 1L), turn().approvalSelection("yolo", 1, false).build().getApprovalSelection());
        assertEquals(Map.of("mode", "yolo", "revision", 1L, "planMode", true),
                turn().approvalSelection("yolo", 1, true).build().getApprovalSelection());
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("yolo", 0, true));
    }

    // 【補足】"auto"（分類器 classifier で自動承認するモード）や権限ルールを含むスナップショットを送れること、
    // それらは revision 0 では拒否されること、空ルールは送らず（キー省略）ルール無しと同じ形になることを検証する。
    @Test
    void carriesClassifierAndRuleSnapshotsAndOmitsEmptyRules() {
        var rules = Map.of("allow", List.of("Read"), "ask", List.<String>of(), "deny", List.of("Bash(rm *)"));
        assertEquals(Map.of("mode", "auto", "revision", 2L, "permissionRules", rules),
                turn().approvalSelection("auto", 2, false, rules).build().getApprovalSelection());
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("auto", 0));
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("auto", 0, false, rules));
        assertThrows(IllegalArgumentException.class, () -> turn().approvalSelection("default", 0, false, rules));
        var empty = Map.of("allow", List.<String>of(), "ask", List.<String>of(), "deny", List.<String>of());
        assertEquals(turn().approvalSelection("default", 1).build().getApprovalSelection(),
                turn().approvalSelection("default", 1, false, empty).build().getApprovalSelection());
    }

    // 【補足】eventDelivery（イベントを ingest 方式で取り込む指定）は eventIngest() を呼んだときだけ付く。
    // turnId は空文字や 65 文字以上を拒否する（上限 64 文字）。
    @Test
    void requestsEventIngestOnlyWhenAsked() {
        assertEquals(false, turn().build().toJson().containsKey("eventDelivery"));
        assertEquals(Map.of("mode", "ingest", "turnId", "turn-1"),
                turn().eventIngest("turn-1").build().toJson().get("eventDelivery"));
        assertThrows(IllegalArgumentException.class, () -> turn().eventIngest(""));
        assertThrows(IllegalArgumentException.class, () -> turn().eventIngest("t".repeat(65)));
    }

    // 【補足】digest が添付リソースの中身まで含めて計算されることを検証する。URI が同じでも本文が
    // "first" と "second" で異なれば digest も異なる。本文テキストだけをハッシュすると、添付だけ差し替えた
    // 再送を「同じ要求」と誤判定してしまうため。
    @Test
    void hashesEveryInlineAttachmentByteRatherThanOnlyThePromptText() {
        var first = List.<Map<String, Object>>of(Map.of("type", "resource", "resource",
                Map.of("uri", "managed-input:///a.txt", "mimeType", "text/plain", "text", "first")));
        var next = List.<Map<String, Object>>of(Map.of("type", "resource", "resource",
                Map.of("uri", "managed-input:///a.txt", "mimeType", "text/plain", "text", "second")));
        assertNotEquals(SubmitHarnessTurn.computePayloadDigest(first), SubmitHarnessTurn.computePayloadDigest(next));
    }
}
