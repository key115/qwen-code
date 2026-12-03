package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import java.util.function.Function;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: CsiNativeActivationProof（contracts/ 配下。TypeScript 側の managed セッションが
// CSI ボリュームに書いたセッションジャーナルを Java の Broker が先頭から再生（replay）し、
// 「元のワーカーが正しく書いた履歴か」を証明する検証器）のうち、モデルの最終出力（final output）
// 部分を検証するテスト。
// 【補足】用語:
//   - ジャーナル: JSONL（1 行 1 レコード）の追記ログ。複数イベント + 末尾のコミットマーカーで 1 トランザクション。
//   - requests: 各トランザクションのメタデータ（operation、シーケンス番号、ダイジェスト、recordBytesBase64 など）。
//   - Prefix: 先頭から N 件のトランザクションを再生した時点の累積状態（入力、チェックポイント、試行、ツール意図/受領など）。
//     advance() で 1 トランザクションずつ進める。不正があれば RuntimeBrokerException
//     （コード csi_original_activation_unavailable）。
//   - リソース: ジャーナルから ID + SHA-256 ダイジェストで参照される本文（メッセージ本体など）。bodies に保持する。
// 【補足】フィクスチャ（src/test/resources/）は TypeScript の本番コード（packages/core の managed-runtime）を
// 動かして生成したもの（csi-native-final-output-generator.mjs 参照）。先頭 18 件は
// csi-native-read-continuation-fixture.json から、その後ろの「出力を確定するトランザクション」は
// csi-native-final-output-fixture.json から取り、連結して使う。
// 【補足】このディレクトリはビルド/CI 対象外の保管用ソース（README.md 参照）。
class CsiNativeFinalOutputProofTest {
    // 【補足】以下のフィールドはテストごとに作り直される（JUnit 5 はテストメソッドごとに新しいインスタンスを作る）。
    //   original: 元のプロビジョニング要求（テナント/ワークスペース/セッション ID）。ジャーナルの各レコードがこれと一致するか検証に使う
    //   reader: リソース参照（resourceId）から本文バイト列を引く関数
    //   genesis: セッション作成時の 2 レコード（エンジン宣言 + ヘッダー）から得た起点情報
    //   activation: 最初のトランザクション（index 0）から得た「このワーカーが書き手として有効化された」証明
    private static final ObjectMapper JSON = new ObjectMapper();
    private final JsonNode seed = fixture("csi-native-read-continuation-fixture.json");
    private final List<JsonNode> requests = requests();
    private final RuntimeProvisionRequest original = CsiFilesRetirementProfile.request(new ContextBinding(
            seed.path("sessionKey").path("tenantId").textValue(),
            seed.path("sessionKey").path("workspaceId").textValue(), 1, "unit-storage", ".",
            CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1), seed.path("cwd").textValue(),
            seed.path("sessionKey").path("sessionId").textValue());
    private final Map<String, byte[]> bodies = bodies();
    private final Function<JsonNode, byte[]> reader = ref -> bodies.get(ref.path("resourceId").textValue());
    private final String writer = seed.path("writerId").textValue();
    private final CsiNativeActivationProof.Genesis genesis = CsiNativeActivationProof.genesis(
            records(seed.path("sessionCreate")), original, reader);
    private final CsiNativeActivationProof.Activation activation = CsiNativeActivationProof.activation(
            transaction(0), requests.getFirst(), original, writer, genesis.definitionDigest(), null, reader);

    // 【補足】正常系: TypeScript が実際に書いた「分割（chunked）された最終出力」を受理し、その後の
    // ツール結果消費 → ターン確定（turn_settled）まで再生できることを確認する:
    //   1. 21 件目までで出力が確定（assistantCommitted）し、ストリーム途中状態が残っていない
    //   2. 最終メッセージは managed-message-chunks（複数チャンク）で、連結すると「思考」×17000 の思考テキスト、
    //      元の署名（thoughtSignature）、inlineData（Base64 "AQID" = バイト 1,2,3）が復元できる
    //   3. completeOutputTail は「出力確定直後」でしか成立せず、消費後に呼ぶと拒否される
    @Test
    void validatesTheActualTypescriptAtomicChunkedOutputThenConsumesAndSettles() {
        var completed = prefix(21);
        assertTrue(completed.assistantCommitted());
        assertNull(completed.stream());
        assertEquals(23, requests.get(20).path("lastSequence").longValue());
        assertEquals("managed-message-chunks", completed.attempt().finalMessageRef().path("kind").textValue());
        assertEquals(completed.lastMessageId(), transaction(19).events().getFirst().path("payload").path("messageId").textValue());
        assertEquals(completed.intents().keySet(), CsiNativeActivationProof.completeOutputTail(completed, 23));
        var record = outputRecord();
        assertEquals("思考".repeat(17000), record.path("message").path("parts").get(0).path("text").textValue());
        assertEquals("original-signature", record.path("message").path("parts").get(0).path("thoughtSignature").textValue());
        assertEquals("AQID", record.path("message").path("parts").get(2).path("inlineData").path("data").textValue());
        var consumed = advance(21, completed);
        consumed.checkpoint().state().path("tools").path("items").forEach(item -> assertTrue(item.path("consumed").booleanValue()));
        assertThrows(RuntimeBrokerException.class, () -> CsiNativeActivationProof.completeOutputTail(consumed, 24));
        assertEquals("turn_settled", advance(22, consumed).checkpoint().state().path("continuation").path("phase").textValue());
    }

    // 【補足】チェックポイントのページング（大きくなったツール項目・バインディングを別リソースの「ページ」に
    // 追い出し、本体からは参照だけ持つ形式）を検証する。
    //   - substitute = false: ページ化しても、論理的な状態は元の（ページ化しない）期待状態と正規形で一致する
    //   - substitute = true: ページ内のツール項目の inputDigest をすり替えると拒否される
    // 手順: 期待状態をコピー → items/bindings をページへ移す → 本体を差し替えたリソースを作る →
    //       トランザクション 21 のイベントとメタデータ（ダイジェスト等）を新リソースに付け替えて再生する。
    @Test
    void pagedReceiptsPreserveTheNativeExpectedTransitionAndRejectSubstitution() {
        var before = prefix(21);
        var expectedState = advance(21, before).checkpoint().state();
        for (boolean substitute : List.of(false, true)) {
            ObjectNode logical = expectedState.deepCopy();
            ObjectNode page = JSON.createObjectNode().put("storageProfile", ManagedCheckpointHistory.KIND + "/1");
            page.set("sessionKey", logical.path("identity").path("sessionKey").deepCopy());
            page.set("turnId", logical.path("identity").path("turnId").deepCopy());
            page.set("promptId", logical.path("identity").path("promptId").deepCopy());
            page.putNull("previous");
            page.set("items", logical.path("tools").path("items").deepCopy());
            page.set("bindings", logical.path("runtime").path("bindings").deepCopy());
            page.put("toolCount", page.path("items").size()).put("bindingCount", page.path("bindings").size());
            if (substitute) {
                ((ObjectNode) page.path("items").get(0)).put("inputDigest", "0".repeat(64));
            }
            ObjectNode pageRef = pagingResource(ManagedCheckpointHistory.KIND, page);
            ((ObjectNode) logical.path("tools")).putArray("items");
            ((ObjectNode) logical.path("runtime")).putArray("bindings");
            logical.put("storageProfile", ManagedCheckpointHistory.PROFILE);
            ObjectNode history = logical.putObject("history").put("toolCount", page.path("items").size())
                    .put("bindingCount", page.path("bindings").size());
            history.set("ref", pageRef);
            ObjectNode rootRef = pagingResource("managed-checkpoint", logical);
            var tx = transaction(21);
            var events = tx.events().stream().<JsonNode>map(JsonNode::deepCopy).toList();
            ((ObjectNode) events.getLast().path("payload")).set("stateRef", rootRef);
            ObjectNode metadata = requests.get(21).deepCopy();
            metadata.put("contentDigest", rootRef.path("digest").textValue());
            metadata.put("latestCheckpointResourceId", rootRef.path("resourceId").textValue());
            var changed = new CsiNativeActivationProof.Transaction(events, tx.lastRecordUuid());
            if (substitute) {
                assertEquals("csi_original_activation_unavailable", assertThrows(RuntimeBrokerException.class,
                        () -> advance(changed, metadata, before)).getCode());
            } else {
                var restored = advance(changed, metadata, before).checkpoint();
                assertEquals(rootRef, restored.ref());
                assertEquals(CsiNativeActivationProof.canonical(expectedState), CsiNativeActivationProof.canonical(restored.state()));
            }
        }
    }

    // 【補足】JSON 本文を新しいリソースとして bodies に登録し、参照オブジェクト
    // （resourceId / kind / schemaVersion / byteLength / digest）を返すヘルパー。
    private ObjectNode pagingResource(String kind, JsonNode body) {
        byte[] raw = CsiNativeActivationProof.utf8(body.toString());
        String id = java.util.UUID.randomUUID().toString();
        bodies.put(id, raw);
        return JSON.createObjectNode().put("resourceId", id).put("kind", kind).put("schemaVersion", 1)
                .put("byteLength", raw.length).put("digest", CsiNativeActivationProof.sha256(raw));
    }

    // 【補足】旧形式（出力確定トランザクションが最初のマーカーイベントだけで、本文参照を持たない）も再生自体は
    // 受理するが、finalMessageRef が無いので「完全な出力の証明」（completeOutputTail）は与えないことを確認する。
    @Test
    void retainsTheMarkerOnlyLegacyShapeWithoutGivingItCompleteOutputProof() {
        var tx = transaction(20);
        ObjectNode metadata = requests.get(20).deepCopy();
        metadata.put("contentDigest", tx.events().getFirst().path("payload").path("routeRef").path("digest").textValue());
        var marker = advance(new CsiNativeActivationProof.Transaction(List.of(tx.events().getFirst()), tx.lastRecordUuid()),
                metadata, prefix(20));
        assertNull(marker.attempt().finalMessageRef());
        assertThrows(RuntimeBrokerException.class, () -> CsiNativeActivationProof.completeOutputTail(marker, 22));
    }

    // 【補足】試行（attempt）との紐付けを改ざんしたら拒否: modelAttemptId / parentMessageId の差し替え、
    // イベントの subject.epoch 変更、メタデータの contentDigest 変更。
    @Test
    void refusesDifferentAttemptScopeAndDigestBindings() {
        for (String field : List.of("modelAttemptId", "parentMessageId")) {
            Changed changed = changedRecord(record -> {});
            ((ObjectNode) changed.tx().events().get(1).path("payload")).put(field, "11111111-1111-4111-8111-111111111111");
            refused(changed);
        }
        Changed scope = changedRecord(record -> {});
        ((ObjectNode) scope.tx().events().get(1).path("subject")).put("epoch", 2);
        refused(scope);
        Changed digest = changedRecord(record -> {});
        ((ObjectNode) digest.metadata()).put("contentDigest", "0".repeat(64));
        refused(digest);
    }

    // 【補足】ダイジェストを正しく再計算して付け替えた（rebound）出力レコードでも、中身が元の流れと矛盾すれば拒否:
    // 親 UUID・モデル名・プロンプト ID の差し替え、画面に流したストリーム本文の変更、role を user に変更。
    // ダイジェストだけでなく内容の整合性まで見ていることの確認。
    @Test
    void refusesAChangedParentModelStreamOrPromptInsideAReboundCompleteRecord() {
        for (String field : List.of("parentUuid", "model", "daemonPromptId")) {
            refused(changedRecord(record -> record.put(field, "foreign")));
        }
        refused(changedRecord(record -> ((ObjectNode) record.path("message").path("parts").get(1)).put("text", "changed visible stream")));
        refused(changedRecord(record -> ((ObjectNode) record.path("message")).put("role", "user")));
    }

    // 【補足】inlineData（画像などのバイナリを Base64 で埋め込んだもの）は、識別子用の文字列長制限より長くても、
    // 正規の Base64 なら受理される（8192 バイト → 約 11 KB の Base64）。
    @Test
    void acceptsCanonicalInlineDataBeyondTheIdentifierStringLimit() {
        String encoded = Base64.getEncoder().encodeToString(new byte[8192]);
        Changed changed = changedRecord(record -> ((ObjectNode) record.path("message").path("parts").get(2).path("inlineData"))
                .put("data", encoded));
        assertNotNull(advance(changed.tx(), changed.metadata(), prefix(20)).attempt().finalMessageRef());
    }

    // 【補足】拒否されるパーツ: 空/不正文字/パディング欠落（"AQI"）/非正規ビット（"AR=="）の Base64、
    // 不正な mimeType、文字列の thought、数値の thoughtSignature、functionCall の混入、未知フィールド。
    // 【補足】"AR==" は 1 バイトしか表さないのに余りビットが 0 でない、正規でない Base64 表記。
    @Test
    void refusesUnsupportedPartsAndNonCanonicalInlineData() {
        for (String encoded : List.of("", "%%%", "AQI", "AR==")) {
            refused(changedRecord(record -> ((ObjectNode) record.path("message").path("parts").get(2).path("inlineData"))
                    .put("data", encoded)));
        }
        refused(changedRecord(record -> ((ObjectNode) record.path("message").path("parts").get(2).path("inlineData"))
                .put("mimeType", "invalid")));
        refused(changedRecord(record -> ((ObjectNode) record.path("message").path("parts").get(0)).put("thought", "true")));
        refused(changedRecord(record -> ((ObjectNode) record.path("message").path("parts").get(0)).put("thoughtSignature", 1)));
        refused(changedRecord(record -> ((ObjectNode) record.path("message").path("parts").get(1)).putObject("functionCall")));
        refused(changedRecord(record -> ((ObjectNode) record.path("message").path("parts").get(1)).put("unknown", true)));
    }

    // 【補足】思考パーツの署名（thoughtSignature）が元と違っても、形式が正しければ受理する。
    // Broker はモデルプロバイダーの署名を独自に検証できない（著者性までは主張しない）ため。
    @Test
    void doesNotClaimIndependentProviderAuthorshipOfLawfulThoughts() {
        Changed changed = changedRecord(record -> ((ObjectNode) record.path("message").path("parts").get(0))
                .put("thoughtSignature", "different lawful signature"));
        assertNotNull(advance(changed.tx(), changed.metadata(), prefix(20)).attempt().finalMessageRef());
    }

    // 【補足】ツール意図（intent）に対する受領（receipt）が 1 件でも欠けていたら、completeOutputTail は拒否する。
    // 「コールド（cold）分類」＝停止中のセッションを外から完了扱いと判断する前に、全ツールの結果が揃っている必要があるため。
    // Prefix は record（不変）なので、receipts だけ差し替えた新しい Prefix を作って試す。
    @Test
    void requiresCompleteIntentReceiptMembershipBeforeColdClassification() {
        var originalPrefix = prefix(21);
        var receipts = new HashMap<>(originalPrefix.receipts());
        receipts.remove(receipts.keySet().iterator().next());
        var changed = new CsiNativeActivationProof.Prefix(originalPrefix.input(), originalPrefix.checkpoint(),
                originalPrefix.lastMessageId(), originalPrefix.attempt(), originalPrefix.assistantCommitted(),
                originalPrefix.stream(), originalPrefix.usedIds(), originalPrefix.pendingBatch(), originalPrefix.batches(),
                originalPrefix.fileHistory(), originalPrefix.intents(), receipts, originalPrefix.nextDeltaOrdinal());
        assertThrows(RuntimeBrokerException.class, () -> CsiNativeActivationProof.completeOutputTail(changed, 23));
    }

    // 【補足】改ざん版トランザクション（20 件目）を再生すると csi_original_activation_unavailable で拒否されることを確認する。
    private void refused(Changed changed) {
        assertEquals("csi_original_activation_unavailable", assertThrows(RuntimeBrokerException.class,
                () -> advance(changed.tx(), changed.metadata(), prefix(20))).getCode());
    }

    // 【補足】20 件目（最終出力を書くトランザクション）の出力レコードを書き換えた改ざん版を作るヘルパー:
    //   1. 出力レコードをコピーし、思考テキストを短くしたうえで mutate で任意の改変を加える
    //   2. 単一リソース（managed-message）として bodies に登録し、イベントの contentRef を付け替える
    //   3. TS 側と同じ規則（"managed-final-output/1" + 試行 ID + 各参照の 5 要素）でダイジェストを再計算し、
    //      メタデータの contentDigest も整合させる
    // こうしてダイジェスト上は辻褄が合った状態にし、「内容の検証」で拒否されるかを試せるようにする。
    private Changed changedRecord(Consumer<ObjectNode> mutate) {
        ObjectNode record = outputRecord().deepCopy();
        ((ObjectNode) record.path("message").path("parts").get(0)).put("text", "short lawful thought");
        mutate.accept(record);
        byte[] bytes = CsiNativeActivationProof.utf8(record.toString());
        ObjectNode ref = JSON.createObjectNode().put("resourceId", "11111111-1111-4111-8111-111111111111")
                .put("kind", "managed-message").put("schemaVersion", 1).put("byteLength", bytes.length)
                .put("digest", CsiNativeActivationProof.sha256(bytes));
        bodies.put(ref.path("resourceId").textValue(), bytes);
        var tx = transaction(20);
        var events = tx.events().stream().<JsonNode>map(JsonNode::deepCopy).toList();
        ((ObjectNode) events.get(1).path("payload")).set("contentRef", ref);
        ObjectNode metadata = requests.get(20).deepCopy();
        var payload = events.getFirst().path("payload");
        var digest = JSON.createArrayNode().add("managed-final-output/1").add(payload.path("attemptId"));
        for (JsonNode item : List.of(payload.path("routeRef"), payload.path("inputCheckpointRef"), payload.path("usageRef"), ref)) {
            digest.add(JSON.createArrayNode().add(item.path("resourceId")).add(item.path("kind"))
                    .add(item.path("schemaVersion")).add(item.path("byteLength")).add(item.path("digest")));
        }
        metadata.put("contentDigest", CsiNativeActivationProof.sha256(CsiNativeActivationProof.utf8(digest.toString())));
        return new Changed(new CsiNativeActivationProof.Transaction(events, tx.lastRecordUuid()), metadata);
    }

    // 【補足】20 件目の contentRef（チャンクのマニフェスト）を読み、各パートのバイト列を連結して出力レコード JSON を復元する。
    private JsonNode outputRecord() {
        JsonNode ref = transaction(20).events().get(1).path("payload").path("contentRef");
        JsonNode manifest = readJson(reader.apply(ref));
        var bytes = new ByteArrayOutputStream();
        manifest.path("parts").forEach(part -> bytes.writeBytes(reader.apply(part)));
        return readJson(bytes.toByteArray());
    }

    // 【補足】トランザクション 1 〜 exclusive-1 を順に再生した Prefix を返す（0 件目は activation の生成に使用済み）。
    private CsiNativeActivationProof.Prefix prefix(int exclusive) {
        var prefix = CsiNativeActivationProof.Prefix.empty();
        for (int index = 1; index < exclusive; index++) {
            prefix = advance(index, prefix);
        }
        return prefix;
    }

    private CsiNativeActivationProof.Prefix advance(int index, CsiNativeActivationProof.Prefix prefix) {
        return advance(transaction(index), requests.get(index), prefix);
    }

    private CsiNativeActivationProof.Prefix advance(CsiNativeActivationProof.Transaction tx, JsonNode metadata,
            CsiNativeActivationProof.Prefix prefix) {
        return CsiNativeActivationProof.advance(tx, metadata, original, writer, genesis, activation,
                metadata.path("expectedJournalRevision").longValue(), metadata.path("expectedCommittedSequence").longValue(),
                prefix, reader);
    }

    // 【補足】index 件目のレコードを、直前トランザクション最後のレコード UUID を親として検証済み Transaction に変換する
    // （レコードは parentUuid で鎖のようにつながっているため、親を指定して連続性を確認する）。
    private CsiNativeActivationProof.Transaction transaction(int index) {
        JsonNode prior = index == 0 ? seed.path("sessionCreate") : requests.get(index - 1);
        return CsiNativeActivationProof.transaction(records(requests.get(index)), requests.get(index), original,
                records(prior).getLast().path("uuid").textValue());
    }

    private static List<JsonNode> records(JsonNode request) {
        return CsiNativeActivationProof.records(Base64.getDecoder().decode(request.path("recordBytesBase64").textValue()));
    }

    // 【補足】読み込み済みシード（先頭 18 件）と final-output フィクスチャの後続トランザクションを連結する。
    private List<JsonNode> requests() {
        JsonNode tail = fixture("csi-native-final-output-fixture.json");
        assertEquals(18, tail.path("seedPrefixTransactions").intValue());
        List<JsonNode> requests = new ArrayList<>();
        for (int index = 0; index < 18; index++) {
            requests.add(seed.path("transactions").get(index));
        }
        tail.path("transactions").forEach(requests::add);
        return List.copyOf(requests);
    }

    // 【補足】全トランザクションに添付されたリソース本文を resourceId → バイト列で集める。
    // bytesBase64 が無いものは以前に登録済みの同じ ID を再利用し、ダイジェストと長さが一致することも確認する。
    private Map<String, byte[]> bodies() {
        Map<String, byte[]> result = new HashMap<>();
        List<JsonNode> all = new ArrayList<>(requests);
        all.addFirst(seed.path("sessionCreate"));
        for (JsonNode request : all) {
            for (JsonNode resource : request.path("resources")) {
                byte[] bytes = resource.has("bytesBase64")
                        ? Base64.getDecoder().decode(resource.path("bytesBase64").textValue())
                        : result.get(resource.path("resourceId").textValue());
                assertNotNull(bytes);
                assertEquals(resource.path("digest").textValue(), CsiNativeActivationProof.sha256(bytes));
                assertEquals(resource.path("byteLength").longValue(), bytes.length);
                result.put(resource.path("resourceId").textValue(), bytes);
            }
        }
        return result;
    }

    private static JsonNode fixture(String file) {
        try (var stream = CsiNativeFinalOutputProofTest.class.getResourceAsStream("/" + file)) {
            if (stream == null) {
                throw new IllegalStateException("Original final-output fixture is unavailable");
            }
            return JSON.readTree(stream);
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    private static JsonNode readJson(byte[] bytes) {
        try {
            return JSON.readTree(bytes);
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】改ざん版のトランザクションとメタデータの組。record は Java 16+ の不変データクラス。
    private record Changed(CsiNativeActivationProof.Transaction tx, JsonNode metadata) {
    }
}
