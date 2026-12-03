package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.VerificationFixtures;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedCsiProtocol;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: ManagedCsiProtocol の「ワーカー確認応答（acknowledgement、ACK）」部分の単体テスト。
// ACK は、CSI ワーカーが「このセッション/プロンプト/世代の履歴を受け取って保存した」と Broker に返す
// 受領証のようなもの（パスは /internal/managed-runtime/csi/v1/acknowledge）。
// 受領証を偽造・取り違えされると別セッションのデータを確定扱いしてしまうため、Broker 側では
//   - JSON の厳格パース（重複キー・後続トークン・不正 UTF-8・16 KiB 超過を拒否）
//   - 全フィールドの完全一致チェック（1 つでも欠落・変更があれば拒否）
//   - 数値や文字列の正規形チェック（JavaScript の数値丸めや Unicode 正規化の差を許さない）
// を行う。このテストはそれらの境界を網羅的に確かめる。
// 【補足】期待値は TypeScript 側と共有の packages/cli/src/serve/contracts/managed-csi-worker-ack-v1.fixtures.json。
// 【補足】fixtures()/map()/with()/scope()/lease()/session() は public static で、他のテスト
// （CsiNative*ProofTest など）からも再利用されるヘルパー。
// 【補足】このディレクトリはビルド/CI 対象外の保管用ソース（README.md 参照）。
public class ManagedCsiAcknowledgementProtocolTest {
    // 【補足】共有フィクスチャ JSON を、本番と同じ厳格パーサー（parseAcknowledgement）で読み込む。
    public static Map<String, Object> fixtures() throws Exception {
        return ManagedCsiProtocol.parseAcknowledgement(Files.readAllBytes(
                VerificationFixtures.moduleRoot().resolve("../cli/src/serve/contracts/managed-csi-worker-ack-v1.fixtures.json")));
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> map(Object value) {
        return (Map<String, Object>) value;
    }

    // 【補足】元の Map を変更せず、1 フィールドだけ差し替えたコピーを返す（改ざんパターンを作るためのヘルパー）。
    // value に null を渡すと「そのフィールドを壊した」状態を表す。
    public static Map<String, Object> with(Map<String, Object> original, String field, Object value) {
        var changed = new LinkedHashMap<>(original);
        changed.put(field, value);
        return changed;
    }

    // 【補足】以下 3 つは、フィクスチャの boot/response から本番と同じドメインオブジェクト
    // （RuntimeScope: ワークスペースの範囲、RuntimeLease: Runtime の接続先とトークン、RuntimeSession: セッション ID）を組み立てる。
    public static RuntimeScope scope(Map<String, Object> boot) {
        var context = map(boot.get("context"));
        return new RuntimeScope((String) context.get("tenantId"), (String) context.get("workspaceId"),
                (String) context.get("workspaceGeneration"), (String) context.get("mountRoot"),
                (String) context.get("capabilityDigest"), (String) context.get("isolationClass"));
    }

    public static RuntimeLease lease(Map<String, Object> boot, URI endpoint) {
        var context = map(boot.get("context"));
        return new RuntimeLease((String) context.get("runtimeInstanceId"), endpoint, (String) context.get("token"),
                (String) context.get("leaseId"), BrokerValues.exactLong(context.get("epoch")));
    }

    public static RuntimeSession session(Map<String, Object> fixture) {
        var response = map(fixture.get("response"));
        return new RuntimeSession((String) map(response.get("captureIdentity")).get("sessionId"),
                (String) map(response.get("reference")).get("sessionId"), "continuation", scope(map(fixture.get("boot"))));
    }

    // 【補足】正常系: 共有フィクスチャがそのまま検証を通ること、定数（パス・ACK のプロトコル名）が TS 側と一致すること、
    // JSON のキー順序を逆にしても同じ結果になる（順序に依存しない）ことを確認する。
    // 最後の println は、どの Jackson（JSON ライブラリ）のバージョン/JAR で動いたかをログに残すための診断出力。
    @Test
    void consumesTheSharedClosedFixtureAndKeepsDistinctSessionPromptAndGenerationPins() throws Exception {
        var fixture = fixtures();
        var boot = map(fixture.get("boot"));
        var request = map(fixture.get("request"));
        var response = map(fixture.get("response"));
        var capture = map(response.get("captureIdentity"));
        var pod = map(fixture.get("expectedPod"));
        assertEquals(fixture.get("ackPath"), ManagedCsiProtocol.ACKNOWLEDGE_PATH);
        assertEquals(fixture.get("workerAck"), ManagedCsiProtocol.WORKER_ACK);
        ManagedCsiProtocol.validateAcknowledgementRequest(request, boot, pod);
        ManagedCsiProtocol.validateAcknowledgementIdentity(lease(boot, URI.create("http://127.0.0.1:1")),
                session(fixture), boot, request, capture);
        assertEquals(response, ManagedCsiProtocol.verifyAcknowledgement(response, request, boot, pod, capture));
        var reordered = new LinkedHashMap<String, Object>();
        response.keySet().stream().sorted(java.util.Comparator.reverseOrder()).forEach(key -> reordered.put(key, response.get(key)));
        assertEquals(response, ManagedCsiProtocol.verifyAcknowledgement(reordered, request, boot, pod, capture));
        System.out.println("ACK strict Jackson " + new ObjectMapper().version() + " "
                + ObjectMapper.class.getProtectionDomain().getCodeSource().getLocation());
    }

    // 【補足】異常系の総当たり: 応答のトップレベル、captureIdentity、各グループ（reference など）の
    // どのフィールドを 1 つ壊しても IllegalArgumentException になることを確認する（第 3 引数はどのフィールドで
    // 失敗したかを示すメッセージ）。未知のフィールド（acknowledged）を足した場合も拒否される。
    @Test
    void refusesEveryChangedResponseFieldAndEveryCaptureField() throws Exception {
        var fixture = fixtures();
        var boot = map(fixture.get("boot"));
        var request = map(fixture.get("request"));
        var response = map(fixture.get("response"));
        var capture = map(response.get("captureIdentity"));
        var pod = map(fixture.get("expectedPod"));
        for (String field : response.keySet()) {
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.verifyAcknowledgement(
                    with(response, field, null), request, boot, pod, capture), field);
        }
        for (String field : capture.keySet()) {
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.verifyAcknowledgement(
                    with(response, "captureIdentity", with(capture, field, null)), request, boot, pod, capture), field);
        }
        for (String group : new String[] {"reference", "acknowledgement", "context", "storage", "pod"}) {
            var original = map(response.get(group));
            for (String field : original.keySet()) {
                assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.verifyAcknowledgement(
                        with(response, group, with(original, field, null)), request, boot, pod, capture), group + "." + field);
            }
        }
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.verifyAcknowledgement(
                with(response, "acknowledged", true), request, boot, pod, capture));
    }

    // 【補足】値の境界チェック:
    //   - historyRevision: 1 以上の整数のみ。9_007_199_254_740_991 は JavaScript の Number.MAX_SAFE_INTEGER
    //     （2^53 - 1）で、それを超えると TS 側で精度が落ちるため上限としている
    //   - manifest.byteLength: 1〜65536 の整数のみ（文字列や小数は不可）
    //   - callId: 空文字、正規化されていない Unicode（e + 結合アクセント）、NUL、孤立サロゲート、長すぎる文字列は不可
    //   - retirementId の大文字 UUID、未知の deliveryStatus、digest の不一致、余計な state も拒否
    @Test
    void validatesReceiptNumericDigestUnicodeAndCanonicalIdentityBoundaries() throws Exception {
        var fixture = fixtures();
        var boot = map(fixture.get("boot"));
        var request = map(fixture.get("request"));
        var pod = map(fixture.get("expectedPod"));
        var receipt = map(request.get("acknowledgement"));
        var manifest = map(receipt.get("manifest"));
        for (Object value : new Object[] {0, -1, 1.5, "7", 9_007_199_254_740_992L}) {
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateAcknowledgementRequest(
                    with(request, "acknowledgement", with(receipt, "historyRevision", value)), boot, pod));
        }
        assertDoesNotThrow(() -> ManagedCsiProtocol.validateAcknowledgementRequest(
                with(request, "acknowledgement", with(receipt, "historyRevision", 9_007_199_254_740_991L)), boot, pod));
        for (Object value : new Object[] {0, 65537, "1024", 2.5}) {
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateAcknowledgementRequest(
                    with(request, "acknowledgement", with(receipt, "manifest", with(manifest, "byteLength", value))), boot, pod));
        }
        for (String value : new String[] {"", "e\u0301", "\u0000", "\ud800", "界".repeat(171)}) {
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateAcknowledgementRequest(
                    with(request, "reference", with(map(request.get("reference")), "callId", value)), boot, pod));
        }
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateAcknowledgementRequest(
                with(request, "retirementId", "550E8400-E29B-41D4-A716-446655440000"), boot, pod));
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateAcknowledgementRequest(
                with(request, "acknowledgement", with(receipt, "deliveryStatus", "blocked")), boot, pod));
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateAcknowledgementRequest(
                with(request, "acknowledgement", with(receipt, "manifest", with(manifest, "digest", "sha256:" + "b".repeat(64)))), boot, pod));
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateAcknowledgementRequest(
                with(request, "state", "ACKNOWLEDGED"), boot, pod));
    }

    // 【補足】厳格 JSON リーダーの検証: 重複キー（ネスト内も）、後続トークン（"{} {}"）、オブジェクト以外のトップレベル、
    // 不正な UTF-8 バイト列、16 KiB 超の本文を拒否する。末尾の空白は許可し、ちょうど 16 KiB は通る。
    // また、JSON のエスケープ表記（バックスラッシュ u d800）経由で孤立サロゲートを紛れ込ませても、パース後の検証で拒否されることを確認する。
    @Test
    void strictReaderRejectsDuplicateKeysMalformedUtf8TrailingTokensAndOversizeBodies() throws Exception {
        for (String json : new String[] {"{\"a\":null,\"a\":1}", "{\"a\":{\"b\":1,\"b\":2}}", "{} {}", "[]", "null"}) {
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.parseAcknowledgement(json.getBytes(StandardCharsets.UTF_8)), json);
        }
        assertEquals(Map.of(), ManagedCsiProtocol.parseAcknowledgement("{} \n\t".getBytes(StandardCharsets.UTF_8)));
        assertEquals(Map.of(), ManagedCsiProtocol.parseAcknowledgement(("{}" + " ".repeat(16 * 1024 - 2)).getBytes(StandardCharsets.UTF_8)));
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.parseAcknowledgement(new byte[] {(byte) 0xc3, 0x28}));
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.parseAcknowledgement(new byte[16 * 1024 + 1]));
        var fixture = fixtures();
        var request = map(fixture.get("request"));
        var escaped = new String(JsonCodec.encode(request), StandardCharsets.UTF_8)
                .replace("call-a", "\\ud800");
        var decoded = ManagedCsiProtocol.parseAcknowledgement(escaped.getBytes(StandardCharsets.UTF_8));
        assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.validateAcknowledgementRequest(
                decoded, map(fixture.get("boot")), map(fixture.get("expectedPod"))));
        assertTrue(new String(JsonCodec.encode(request), StandardCharsets.UTF_8).length() < 16 * 1024);
    }

    // 【補足】通信上（wire）の数値表記の検証: 7.0 / 7e0 / 7E+0 のように値としては 7 でも書き方が違うもの、
    // JavaScript では 7 に丸められてしまう 7.0000000000000001、0 / -0 / 負数はすべて拒否する。
    // Java と JS で同じ値と解釈される「正規の正整数リテラル」だけを受け付けることで、両言語間の解釈差をなくす。
    @Test
    void numericWireTokensMustBeCanonicalPositiveIntegerLiteralsWithoutJsRounding() throws Exception {
        var fixture = fixtures();
        String original = new String(JsonCodec.encode(fixture.get("response")), StandardCharsets.UTF_8);
        for (String number : new String[] {"7.0", "7e0", "7E+0", "7.0000000000000001", "0", "-0", "-7"}) {
            String json = original.replace("\"historyRevision\":7", "\"historyRevision\":" + number);
            assertThrows(IllegalArgumentException.class, () -> ManagedCsiProtocol.parseAcknowledgement(json.getBytes(StandardCharsets.UTF_8)), number);
        }
        assertDoesNotThrow(() -> ManagedCsiProtocol.parseAcknowledgement(original.getBytes(StandardCharsets.UTF_8)));
    }
}
