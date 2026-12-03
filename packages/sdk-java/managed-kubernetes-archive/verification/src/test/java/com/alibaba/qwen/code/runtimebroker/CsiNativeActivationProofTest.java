package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.function.Function;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: CsiNativeActivationProof（contracts/ 配下。TypeScript 側の managed セッションが
// CSI ボリュームに書いたジャーナルを Java の Broker が再生・検証する証明器）のうち、
//   - ジャーナルの読み取り（records: JSONL の厳格パース）
//   - セッションの起点（genesis: エンジン宣言 + ヘッダーの 2 レコード）
//   - トランザクション（transaction: イベント群 + コミットマーカー、ダイジェストと parentUuid の鎖）
//   - アクティベーション（activation: どのワーカーが何エポック目の書き手として有効か、リース期限、更新）
//   - Base64 の正規形と各種サイズ上限
// を検証する単体テスト。不正はすべて RuntimeBrokerException（コード csi_original_activation_unavailable）で拒否される。
// 【補足】なぜ厳しく検証するか: Broker はこのジャーナルを根拠に「元のワーカーが書いた正当な会話状態」と判断して
// セッションを引き継ぐ。ダイジェストさえ合えば中身を変えられる、別ワーカーが割り込める、といった抜け穴があると、
// 改ざんされた会話やツール実行がそのまま正規の履歴として扱われてしまう。
// 【補足】フィクスチャ（src/test/resources/csi-native-activation-fixture.json / csi-native-json-fixture.json）は
// TypeScript の本番コード（packages/core の managed-runtime）を実際に動かして作ったバイト列
// （csi-native-activation-generator.mjs / csi-native-json-generator.mjs）。
// 【補足】このディレクトリはビルド/CI 対象外の保管用ソース（README.md 参照）。
class CsiNativeActivationProofTest {
    // 【補足】フィールド（テストごとに再生成される）:
    //   fixture / expected / key: アクティベーション用フィクスチャと、その期待値（sessionKey、cwd、writerId など）
    //   original: 期待されるテナント/ワークスペース/セッションから組み立てた元のプロビジョニング要求
    //   resources: リソース参照（resourceId）から originalResources 内の本文バイト列を返す関数
    //   jsonFixture / jsonOriginal: 汎用 JSON 値の扱い（数値表現など）を見るための別フィクスチャとその要求
    private static final ObjectMapper JSON = new ObjectMapper();
    private final JsonNode fixture = fixture();
    private final JsonNode expected = fixture.path("expected");
    private final JsonNode key = expected.path("sessionKey");
    private final RuntimeProvisionRequest original = CsiFilesRetirementProfile.request(new ContextBinding(
            key.path("tenantId").textValue(), key.path("workspaceId").textValue(), 1, "unit-storage", ".",
            CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1), expected.path("cwd").textValue(),
            key.path("sessionId").textValue());
    private final Function<JsonNode, byte[]> resources = ref -> {
        for (JsonNode resource : fixture.path("originalResources")) {
            if (ref.path("resourceId").equals(resource.path("ref").path("resourceId"))) {
                return Base64.getDecoder().decode(resource.path("bytesBase64").textValue());
            }
        }
        return null;
    };
    private final JsonNode jsonFixture = readFixture("/csi-native-json-fixture.json");
    private final RuntimeProvisionRequest jsonOriginal = CsiFilesRetirementProfile.request(new ContextBinding(
            jsonFixture.path("sessionKey").path("tenantId").textValue(),
            jsonFixture.path("sessionKey").path("workspaceId").textValue(), 1, "json-unit-storage", ".",
            CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1), jsonFixture.path("cwd").textValue(),
            jsonFixture.path("sessionKey").path("sessionId").textValue());

    // 【補足】canonicalBase64 は、短いテキスト用の上限（4096 文字）ではなく、呼び出し側が宣言した上限
    // （ここでは TERMINAL_CANDIDATE_LIMIT = 16 KiB）でサイズを判定することを確認する。
    // 上限ちょうどのデータ（Base64 で 4096 文字超）を正しくデコードできれば OK。
    @Test
    void canonicalBase64HonoursItsDeclaredLimitInsteadOfTheShortTextCap() {
        byte[] payload = payload(CsiNativeActivationProof.TERMINAL_CANDIDATE_LIMIT);
        String encoded = Base64.getEncoder().encodeToString(payload);
        assertTrue(encoded.length() > 4096, "the payload must encode past the short-text cap");
        ObjectNode value = JSON.createObjectNode().put("bytesBase64", encoded);

        assertArrayEquals(payload, CsiNativeActivationProof.canonicalBase64(value, "bytesBase64",
                CsiNativeActivationProof.TERMINAL_CANDIDATE_LIMIT));
    }

    // 【補足】宣言した上限を 1 バイトでも超えたら拒否する（上限が緩くなりすぎていないことの確認）。
    @Test
    void canonicalBase64StillRefusesAPayloadPastItsDeclaredLimit() {
        ObjectNode value = JSON.createObjectNode().put("bytesBase64",
                Base64.getEncoder().encodeToString(payload(CsiNativeActivationProof.TERMINAL_CANDIDATE_LIMIT + 1)));

        assertThrows(RuntimeBrokerException.class, () -> CsiNativeActivationProof.canonicalBase64(value, "bytesBase64",
                CsiNativeActivationProof.TERMINAL_CANDIDATE_LIMIT));
    }

    // 【補足】フィールドが無い、または文字列でない（数値 42）場合も、NullPointerException 等ではなく
    // 「証明不可」の RuntimeBrokerException として拒否されることを確認する（次のテストも同様）。
    @Test
    void canonicalBase64RefusesAnAbsentFieldAsAnUnavailableProof() {
        assertThrows(RuntimeBrokerException.class, () -> CsiNativeActivationProof.canonicalBase64(
                JSON.createObjectNode(), "bytesBase64", CsiNativeActivationProof.TERMINAL_CANDIDATE_LIMIT));
    }

    @Test
    void canonicalBase64RefusesANonTextualFieldAsAnUnavailableProof() {
        ObjectNode value = JSON.createObjectNode().put("bytesBase64", 42);

        assertThrows(RuntimeBrokerException.class, () -> CsiNativeActivationProof.canonicalBase64(value, "bytesBase64",
                CsiNativeActivationProof.TERMINAL_CANDIDATE_LIMIT));
    }

    // 【補足】サイズ上限同士の整合性チェック（CsiNativeActivationProof の定数に付いた JSDoc 参照）。
    // Base64 は 3 バイト → 4 文字に膨らむので、((n + 2) / 3) * 4 がエンコード後の文字数。
    //   1. レコード用 + 候補用の 2 フィールドを Base64 にした合計が、コミット本体の上限に収まる
    //   2. コミット本体自体を Base64 にしたものが、それを運ぶコマンドの上限に収まる
    // これが崩れると外側の上限が実質の制限になり、内側の上限を上げても理由不明のまま失敗する。
    @Test
    void terminalBase64BoundsFitInsideTheirEnclosingBudgets() {
        int recordChars = ((CsiNativeActivationProof.TERMINAL_RECORD_LIMIT + 2) / 3) * 4;
        int candidateChars = ((CsiNativeActivationProof.TERMINAL_CANDIDATE_LIMIT + 2) / 3) * 4;
        int bodyChars = ((CsiNativeActivationProof.TERMINAL_BODY_LIMIT + 2) / 3) * 4;

        assertTrue(recordChars + candidateChars < CsiNativeActivationProof.TERMINAL_BODY_LIMIT,
                "both terminal base64 fields must fit the commit body, leaving room for its other fields");
        assertTrue(bodyChars < CsiNativeActivationProof.TERMINAL_COMMAND_LIMIT,
                "the body's own base64 must fit the command envelope that carries it");
    }

    // 【補足】指定長のテスト用バイト列（0〜250 の繰り返し）を作る。
    private static byte[] payload(int length) {
        byte[] bytes = new byte[length];
        for (int index = 0; index < length; index++) {
            bytes[index] = (byte) (index % 251);
        }
        return bytes;
    }

    // 【補足】renewed()（リース更新情報だけを差し替えたアクティベーションを作る）の検証:
    // アクティベーション ID・書き手世代・インストール参照は保たれ、更新シーケンスだけが変わる。
    // 期限か更新番号の片方だけ（部分的な証拠）、期限の後退、更新番号 0（後退）は拒否する。
    @Test
    void compactLeaseMetadataPreservesIdentityAndRejectsPartialOrRegressedEvidence() {
        var genesis = genesis();
        var install = activation(transaction(1, genesis.lastRecordUuid()), request(1), genesis, null, resources);
        var renewed = CsiNativeActivationProof.renewed(install, install.expiresAt() + 60_000, 100L);
        assertEquals(install.activationId(), renewed.activationId());
        assertEquals(install.writerGeneration(), renewed.writerGeneration());
        assertEquals(install.installRef(), renewed.installRef());
        assertEquals(100, renewed.renewalSequence());
        rejected(() -> CsiNativeActivationProof.renewed(install, install.expiresAt(), null));
        rejected(() -> CsiNativeActivationProof.renewed(install, null, 1L));
        rejected(() -> CsiNativeActivationProof.renewed(install, install.expiresAt() - 1, 1L));
        rejected(() -> CsiNativeActivationProof.renewed(install, install.expiresAt() + 1, 0L));
    }

    // 【補足】TS が書いた汎用 JSON の 4 ケースが、そのまま（改変なし）なら受理されることを確認する。
    // recordDigest（バイト列全体の SHA-256）も一致させ、フィクスチャ自体が壊れていないことも確かめる。
    @Test
    void acceptsCompleteUnmodifiedNativeJsonProducerTransactions() {
        assertEquals(4, jsonFixture.path("cases").size());
        for (JsonNode sample : jsonFixture.path("cases")) {
            byte[] bytes = Base64.getDecoder().decode(sample.path("recordBytesBase64").textValue());
            assertEquals(sample.path("recordDigest").textValue(), CsiNativeActivationProof.sha256(bytes));
            var parsed = jsonTransaction(CsiNativeActivationProof.records(bytes), sample.path("metadata"));
            assertEquals(1, parsed.events().size());
            assertEquals("00000000-0000-4000-8000-000000000003", parsed.lastRecordUuid());
        }
    }

    // 【補足】ペイロード中の汎用数値は小数や指数表記も許されるが、構造用のカウンター
    // （firstSequence / lastSequence / eventCount / v / sequence）は正規の正整数 1 でなければならない。
    // 1.0、1e0、-1、巨大値への書き換え、メタデータ側を 1.0（double）にした場合をすべて拒否する。
    @Test
    void genericNumbersDoNotRelaxMarkerOrEventStructuralCounters() {
        JsonNode sample = jsonFixture.path("cases").get(2);
        String wire = new String(Base64.getDecoder().decode(sample.path("recordBytesBase64").textValue()),
                StandardCharsets.UTF_8);
        for (String field : List.of("firstSequence", "lastSequence", "eventCount", "v", "sequence")) {
            for (String value : List.of("1.0", "1e0", "-1", "9007199254740991")) {
                String changed = wire.replace("\"" + field + "\":1", "\"" + field + "\":" + value);
                assertTrue(!wire.equals(changed));
                rejected(() -> jsonTransaction(CsiNativeActivationProof.records(
                        changed.getBytes(StandardCharsets.UTF_8)), sample.path("metadata")));
            }
        }
        for (String field : List.of("firstSequence", "lastSequence", "eventCount")) {
            ObjectNode metadata = sample.path("metadata").deepCopy();
            metadata.put(field, 1.0);
            rejected(() -> jsonTransaction(CsiNativeActivationProof.records(
                    wire.getBytes(StandardCharsets.UTF_8)), metadata));
        }
    }

    // 【補足】TS 側で意図的に型を壊したコミットマーカー 6 種（ハッシュは実際の生成物と一致）を拒否する。
    // 「ハッシュが合っていても形が違えば駄目」であることの確認。
    @Test
    void refusesWrongMarkerTypesWithMatchingActualProducerHashes() {
        assertEquals(6, jsonFixture.path("malformedMarkers").size());
        for (JsonNode sample : jsonFixture.path("malformedMarkers")) {
            byte[] bytes = Base64.getDecoder().decode(sample.path("recordBytesBase64").textValue());
            assertEquals(sample.path("recordDigest").textValue(), CsiNativeActivationProof.sha256(bytes));
            rejected(() -> jsonTransaction(CsiNativeActivationProof.records(bytes), sample.path("metadata")));
        }
    }

    // 【補足】ペイロード内の数値は JavaScript と同じ IEEE 754 倍精度（binary64）の意味で扱う:
    //   - -0, 0.0, 0e0, アンダーフローして 0 になる 1e-400 / -1e-400 は「0 と同じ値」として受理
    //   - 倍精度で表せない 1e400 / -1e400（無限大になる）は拒否
    //   - 9007199254740993 は倍精度では 9007199254740992 に丸められるので、同じ値として受理
    // Java 側だけ厳密な値で比較すると、TS が書いたダイジェストと解釈がずれてしまうため。
    @Test
    void preservesBinary64LeafSemanticsAndRejectsOverflow() {
        JsonNode zero = jsonFixture.path("cases").get(2);
        String wire = new String(Base64.getDecoder().decode(zero.path("recordBytesBase64").textValue()),
                StandardCharsets.UTF_8);
        for (String value : List.of("-0", "0.0", "0e0", "1e-400", "-1e-400")) {
            String changed = wire.replace("\"target\":0", "\"target\":" + value);
            assertTrue(!wire.equals(changed));
            assertEquals(1, jsonTransaction(CsiNativeActivationProof.records(changed.getBytes(StandardCharsets.UTF_8)),
                    zero.path("metadata")).events().size());
        }
        for (String value : List.of("1e400", "-1e400")) {
            String changed = wire.replace("\"target\":0", "\"target\":" + value);
            rejected(() -> jsonTransaction(CsiNativeActivationProof.records(changed.getBytes(StandardCharsets.UTF_8)),
                    zero.path("metadata")));
        }
        JsonNode rounded = jsonFixture.path("cases").get(3);
        String changed = new String(Base64.getDecoder().decode(rounded.path("recordBytesBase64").textValue()),
                StandardCharsets.UTF_8).replace("\"target\":9007199254740992", "\"target\":9007199254740993");
        assertEquals(1, jsonTransaction(CsiNativeActivationProof.records(changed.getBytes(StandardCharsets.UTF_8)),
                rounded.path("metadata")).events().size());
    }

    // 【補足】ダイジェストが正しい汎用トランザクションでも、それだけではアクティベーションや初期チェックポイントの
    // 根拠にはならない（専用のイベント形式が必要）ことを確認する。
    @Test
    void matchingGenericDigestDoesNotAuthorizeActivationOrCheckpoint() {
        JsonNode sample = jsonFixture.path("cases").get(0);
        var parsed = jsonTransaction(CsiNativeActivationProof.records(Base64.getDecoder().decode(
                sample.path("recordBytesBase64").textValue())), sample.path("metadata"));
        assertTrue(!CsiNativeActivationProof.hasActivation(parsed));
        var genesis = genesis();
        var install = activation(transaction(1, genesis.lastRecordUuid()), request(1), genesis, null, resources);
        rejected(() -> CsiNativeActivationProof.activation(parsed, request(1), jsonOriginal,
                install.workerId(), genesis.definitionDigest(), null, resources));
        ObjectNode checkpointMetadata = request(1).deepCopy();
        checkpointMetadata.put("operation", "commitCheckpoint");
        rejected(() -> CsiNativeActivationProof.initialCheckpoint(parsed, checkpointMetadata, jsonOriginal,
                install.workerId(), genesis, install, 0, resources));
    }

    // 【補足】汎用 JSON フィクスチャ用に、親 UUID と jsonOriginal を固定してトランザクションを検証するヘルパー。
    private CsiNativeActivationProof.Transaction jsonTransaction(List<JsonNode> records, JsonNode metadata) {
        return CsiNativeActivationProof.transaction(records, metadata, jsonOriginal,
                jsonFixture.path("parentUuid").textValue());
    }

    private static JsonNode readFixture(String name) {
        try (var input = CsiNativeActivationProofTest.class.getResourceAsStream(name)) {
            if (input == null) {
                throw new IllegalStateException("Native JSON fixture is unavailable");
            }
            return JSON.readTree(input);
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】正常系: フィクスチャのファイル全体の SHA-256 を固定値で確認したうえで（意図しない差し替え防止）、
    //   1. 1 件目のトランザクションでインストール（リース 60 秒）
    //   2. 2 件目で更新（renewal、リース 90 秒、更新番号 1）。インストール参照は同じで、本文は再送しない（bytesBase64 なし）
    //   3. 各イベントで expiresAt = occurredAt + leaseDurationMs - 1 が成り立つ
    @Test
    void acceptsUnmodifiedNativeProducerBytesAndRenewalWithChangedLease() {
        assertEquals("330caa04e1ed716cd590b066d5501b0480d29279419d93c3bc9e051014a3a032",
                CsiNativeActivationProof.sha256(fixtureBytes()));
        var genesis = genesis();
        var installTransaction = transaction(1, genesis.lastRecordUuid());
        var install = activation(installTransaction, request(1), genesis, null, resources);
        var renewalTransaction = transaction(2, installTransaction.lastRecordUuid());
        var renewal = activation(renewalTransaction, request(2), genesis, install, resources);
        assertEquals(expected.path("activationId").textValue(), install.activationId());
        assertEquals(expected.path("writerId").textValue(), install.workerId());
        assertEquals(60000, install.leaseDurationMs());
        assertEquals(90000, renewal.leaseDurationMs());
        assertEquals(install.installRef(), renewal.installRef());
        assertEquals(1, renewal.renewalSequence());
        assertEquals(1, request(2).path("resources").size());
        assertEquals(install.installRef(), request(2).path("resources").get(0));
        assertTrue(!request(2).path("resources").get(0).has("bytesBase64"));
        for (var value : List.of(installTransaction, renewalTransaction)) {
            JsonNode event = value.events().getFirst();
            assertEquals(-1, event.path("payload").path("expiresAt").longValue()
                    - event.path("occurredAt").longValue() - event.path("payload").path("leaseDurationMs").longValue());
        }
    }

    // 【補足】後継ワーカーへの引き継ぎ（successor activation）とフェンシング（fencing: 古い書き手を締め出すこと）の検証:
    //   1. 元のリースが期限切れになった時刻（occurredAt = 元の expiresAt）に、エポック 2・書き手世代 3 の
    //      後継アクティベーションを作ると受理される（インストール本文とダイジェストも整合させる）
    //   2. 書き手世代が元と同じ、期限切れ前（1 ms 早い）、エポックの飛び越し（2 ではなく 3）は拒否
    //   3. 元のワーカーの更新は、元のアクティベーション基準なら有効だが、後継の後では拒否される（締め出し）
    @Test
    void acceptsExpiredSuccessorActivationAndFencesTheOriginalSegment() throws Exception {
        var genesis = genesis();
        var originalInstall = transaction(1, genesis.lastRecordUuid());
        var previous = activation(originalInstall, request(1), genesis, null, resources);
        String successor = "550e8400-e29b-41d4-a716-446655440091";
        String activationId = "550e8400-e29b-41d4-a716-446655440092";
        ObjectNode event = originalInstall.events().getFirst().deepCopy();
        event.put("sequence", 2).put("occurredAt", previous.expiresAt());
        event.put("eventId", "activation:" + activationId + ":active");
        ObjectNode payload = (ObjectNode) event.path("payload");
        payload.put("activationId", activationId).put("workerId", successor).put("epoch", 2)
                .put("expiresAt", previous.expiresAt() + 60_000);
        ((ObjectNode) payload.path("subject")).put("scopeId", activationId).put("activationId", activationId)
                .put("epoch", 2);
        JsonNode body = CsiNativeActivationProof.readObject(resources.apply(payload.path("installRef"))).deepCopy();
        ((ObjectNode) body).put("activationId", activationId).put("workerId", successor).put("epoch", 2);
        byte[] bytes = JSON.writeValueAsBytes(body);
        ((ObjectNode) payload.path("installRef")).put("resourceId", activationId).put("byteLength", bytes.length)
                .put("digest", CsiNativeActivationProof.sha256(bytes));
        ObjectNode metadata = request(1).deepCopy();
        metadata.put("writerId", successor).put("writerGeneration", 3).put("activationEpoch", 2)
                .put("firstSequence", 2).put("commandId", activationId + ":active");
        var parsed = new CsiNativeActivationProof.Transaction(List.of(event), originalInstall.lastRecordUuid());
        var successorMetadata = digestForEvents(metadata, parsed.events());
        var installed = CsiNativeActivationProof.activation(parsed, successorMetadata,
                original, successor, genesis.definitionDigest(), previous, ignored -> bytes);
        assertEquals(2, installed.epoch());
        assertEquals(3, installed.writerGeneration());
        assertEquals(successor, installed.workerId());
        ObjectNode oldGeneration = successorMetadata.deepCopy();
        oldGeneration.put("writerGeneration", previous.writerGeneration());
        rejected(() -> CsiNativeActivationProof.activation(parsed, oldGeneration,
                original, successor, genesis.definitionDigest(), previous, ignored -> bytes));
        ObjectNode early = event.deepCopy().put("occurredAt", previous.expiresAt() - 1);
        var earlyTransaction = new CsiNativeActivationProof.Transaction(List.of(early), originalInstall.lastRecordUuid());
        var earlyMetadata = digestForEvents(successorMetadata, earlyTransaction.events());
        rejected(() -> CsiNativeActivationProof.activation(earlyTransaction,
                earlyMetadata, original, successor,
                genesis.definitionDigest(), previous, ignored -> bytes));
        ObjectNode skippedEpoch = event.deepCopy();
        ((ObjectNode) skippedEpoch.path("payload")).put("epoch", 3);
        ((ObjectNode) skippedEpoch.path("payload").path("subject")).put("epoch", 3);
        ObjectNode skippedBody = body.deepCopy();
        skippedBody.put("epoch", 3);
        byte[] skippedBytes = JSON.writeValueAsBytes(skippedBody);
        ((ObjectNode) skippedEpoch.path("payload").path("installRef"))
                .put("byteLength", skippedBytes.length).put("digest", CsiNativeActivationProof.sha256(skippedBytes));
        ObjectNode skippedMetadata = successorMetadata.deepCopy();
        skippedMetadata.put("activationEpoch", 3);
        var skipped = new CsiNativeActivationProof.Transaction(List.of(skippedEpoch), originalInstall.lastRecordUuid());
        var skippedDigest = digestForEvents(skippedMetadata, skipped.events());
        rejected(() -> CsiNativeActivationProof.activation(skipped, skippedDigest,
                original, successor, genesis.definitionDigest(), previous, ignored -> skippedBytes));
        var renewal = transaction(2, originalInstall.lastRecordUuid());
        assertEquals(1, activation(renewal, request(2), genesis, previous, resources).epoch());
        rejected(() -> activation(renewal, request(2), genesis, installed, resources));
    }

    // 【補足】records() の厳格パース: 重複キー、1 行に複数 JSON、不正 UTF-8（0xC0 0x80 は NUL の冗長表現）、
    // 末尾改行なし、空行、1 MiB 超の行をすべて拒否する。
    @Test
    void rejectsDuplicateTrailingInvalidUtf8AndOversizedLines() {
        for (byte[] bytes : List.of("{\"uuid\":1,\"uuid\":2}\n".getBytes(StandardCharsets.UTF_8),
                "{} {}\n".getBytes(StandardCharsets.UTF_8), new byte[] {(byte) 0xc0, (byte) 0x80, '\n'},
                "{}".getBytes(StandardCharsets.UTF_8), "{}\n\n".getBytes(StandardCharsets.UTF_8),
                ("{\"padding\":\"" + "x".repeat(1024 * 1024) + "\"}\n").getBytes(StandardCharsets.UTF_8))) {
            rejected(() -> CsiNativeActivationProof.records(bytes));
        }
    }

    // 【補足】セッション定義（definition）に hooks / mcpServers / approvalMode を追加すると、ダイジェストを合わせ直しても拒否する。
    // これらはツール実行や権限に影響するため、元の定義から広げられては困る。
    // また、createdBy が hosted-harness 以外（imported: 外から取り込んだセッション）も拒否する。
    @Test
    void rejectsImportedOrExpandedGenesisEvenWithMatchingResourceDigest() throws IOException {
        var genesisRecords = records(0);
        JsonNode definitionRef = genesisRecords.getLast().path("managedSession").path("definitionRef");
        ObjectNode definition = (ObjectNode) JSON.readTree(resources.apply(definitionRef));
        for (String field : List.of("hooks", "mcpServers", "approvalMode")) {
            ObjectNode expanded = definition.deepCopy().put(field, "unqualified");
            byte[] bytes = JSON.writeValueAsBytes(expanded);
            var mutated = records(0);
            ObjectNode ref = (ObjectNode) mutated.getLast().path("managedSession").path("definitionRef");
            ref.put("digest", CsiNativeActivationProof.sha256(bytes)).put("byteLength", bytes.length);
            rejected(() -> CsiNativeActivationProof.genesis(mutated, original,
                    candidate -> candidate.path("resourceId").equals(ref.path("resourceId")) ? bytes : resources.apply(candidate)));
        }
        var imported = records(0);
        ((ObjectNode) imported.getLast().path("managedSession")).put("createdBy", "imported");
        rejected(() -> CsiNativeActivationProof.genesis(imported, original, resources));
    }

    // 【補足】イベントダイジェストを再計算して整合させても、アクティベーションの中身
    // （workerId / phase / epoch の変更、イベント直下への subject の追加）が違えば拒否する。
    // インストール本文を 1 ビット反転した場合（参照ダイジェスト不一致）も拒否する。
    @Test
    void rejectsDifferentWorkerBodyAndExtraSubjectWithValidEventDigest() throws IOException {
        var genesis = genesis();
        for (String field : List.of("workerId", "phase", "epoch")) {
            var parsed = transaction(1, genesis.lastRecordUuid());
            ObjectNode payload = (ObjectNode) parsed.events().getFirst().path("payload");
            if (field.equals("epoch")) {
                payload.put(field, 2);
            } else {
                payload.put(field, "different");
            }
            JsonNode metadata = digestForEvents(request(1), parsed.events());
            rejected(() -> activation(parsed, metadata, genesis, null, resources));
        }
        var parsed = transaction(1, genesis.lastRecordUuid());
        ((ObjectNode) parsed.events().getFirst()).set("subject", parsed.events().getFirst().path("payload").path("subject"));
        JsonNode metadata = digestForEvents(request(1), parsed.events());
        rejected(() -> activation(parsed, metadata, genesis, null, resources));
        var valid = transaction(1, genesis.lastRecordUuid());
        JsonNode ref = valid.events().getFirst().path("payload").path("installRef");
        byte[] wrong = resources.apply(ref).clone();
        wrong[0] ^= 1;
        rejected(() -> activation(valid, request(1), genesis, null, candidate -> wrong));
    }

    // 【補足】同じインストールの再適用（置き換え）、1 トランザクション内での重複アクティベーション、
    // 更新番号の飛び越し（1 ではなく 2）を拒否する。
    @Test
    void rejectsReplacementAndDuplicateActivationEvents() {
        var genesis = genesis();
        var installed = transaction(1, genesis.lastRecordUuid());
        var previous = activation(installed, request(1), genesis, null, resources);
        rejected(() -> activation(installed, request(1), genesis, previous, resources));
        var doubled = new CsiNativeActivationProof.Transaction(List.of(installed.events().getFirst(),
                installed.events().getFirst()), installed.lastRecordUuid());
        assertTrue(CsiNativeActivationProof.hasActivation(doubled));
        rejected(() -> activation(doubled, request(1), genesis, null, resources));
        var renewal = transaction(2, installed.lastRecordUuid());
        ((ObjectNode) renewal.events().getFirst().path("payload")).put("renewalSeq", 2);
        rejected(() -> activation(renewal, request(2), genesis, previous, resources));
    }

    // 【補足】レコードの鎖（parentUuid）の改変、メタデータの commitDigest の改変を拒否する。
    @Test
    void rejectsChangedEnvelopeChainAndMarkerDigest() {
        var genesis = genesis();
        var changed = records(1);
        ((ObjectNode) changed.getFirst()).put("parentUuid", "different");
        rejected(() -> CsiNativeActivationProof.transaction(changed, request(1), original, genesis.lastRecordUuid()));
        var metadata = request(1).deepCopy();
        ((ObjectNode) metadata).put("commitDigest", "0".repeat(64));
        rejected(() -> CsiNativeActivationProof.transaction(records(1), metadata, original, genesis.lastRecordUuid()));
    }

    // 【補足】コミットマーカーはそのままでも、イベント（occurredAt）を 1 ms 変えれば eventsDigest が合わず拒否される。
    @Test
    void refusesChangedEventWithUnchangedValidCommitMarker() {
        var genesis = genesis();
        var changed = records(1);
        ObjectNode event = (ObjectNode) changed.getFirst().path("managedSession");
        event.put("occurredAt", event.path("occurredAt").longValue() + 1);
        rejected(() -> CsiNativeActivationProof.transaction(changed, request(1), original, genesis.lastRecordUuid()));
    }

    // 【補足】時刻の上限: 8_640_000_000_000_000 ミリ秒は JavaScript の Date が扱える最大値（約 27 万年後）。
    // expiresAt がちょうどこの値なら受理、それを超える値は（JS の安全な整数の範囲内でも）拒否する。
    @Test
    void nativeTimeBoundaryAcceptsMaximumAndRefusesLargerSafeIntegersWithValidDigest() throws IOException {
        var genesis = genesis();
        for (long[] values : List.of(new long[] {8_639_999_999_940_000L, 8_640_000_000_000_000L},
                new long[] {8_640_000_000_000_001L, 8_640_000_000_060_000L},
                new long[] {1000, 8_640_000_000_000_001L})) {
            var parsed = transaction(1, genesis.lastRecordUuid());
            ((ObjectNode) parsed.events().getFirst()).put("occurredAt", values[0]);
            ((ObjectNode) parsed.events().getFirst().path("payload")).put("expiresAt", values[1]);
            JsonNode metadata = digestForEvents(request(1), parsed.events());
            if (values[1] == 8_640_000_000_000_000L) {
                assertEquals(values[1], activation(parsed, metadata, genesis, null, resources).expiresAt());
            } else {
                rejected(() -> activation(parsed, metadata, genesis, null, resources));
            }
        }
    }

    // 【補足】以下はフィクスチャの requests[index] を読み出して各検証 API に渡す薄いヘルパー。
    // requests[0] がセッション作成（genesis）、[1] がインストール、[2] が更新のトランザクション。
    private CsiNativeActivationProof.Genesis genesis() {
        return CsiNativeActivationProof.genesis(records(0), original, resources);
    }

    private CsiNativeActivationProof.Transaction transaction(int index, String parent) {
        return CsiNativeActivationProof.transaction(records(index), request(index), original, parent);
    }

    private CsiNativeActivationProof.Activation activation(CsiNativeActivationProof.Transaction transaction,
            JsonNode metadata, CsiNativeActivationProof.Genesis genesis, CsiNativeActivationProof.Activation previous,
            Function<JsonNode, byte[]> reader) {
        return CsiNativeActivationProof.activation(transaction, metadata, original,
                expected.path("writerId").textValue(), genesis.definitionDigest(), previous, reader);
    }

    private JsonNode request(int index) {
        return fixture.path("requests").get(index);
    }

    private List<JsonNode> records(int index) {
        return CsiNativeActivationProof.records(Base64.getDecoder().decode(request(index).path("recordBytesBase64").textValue()));
    }

    // 【補足】改変したイベントに合わせて eventsDigest を再計算したメタデータを返す。
    // キーをソートした正規形 JSON（sorted）の SHA-256 で、本番の canonical() と同じ結果になる想定。
    // これにより「ダイジェストは正しいが中身が不正」という状況を作り、内容レベルの検証を試せる。
    private static JsonNode digestForEvents(JsonNode metadata, List<JsonNode> events) throws IOException {
        ObjectNode copy = metadata.deepCopy();
        byte[] canonical = JSON.writeValueAsBytes(events.stream().map(CsiNativeActivationProofTest::sorted).toList());
        copy.put("eventsDigest", CsiNativeActivationProof.sha256(canonical));
        return copy;
    }

    private static Object sorted(JsonNode node) {
        if (node.isObject()) {
            Map<String, Object> values = new TreeMap<>();
            node.fields().forEachRemaining(field -> values.put(field.getKey(), sorted(field.getValue())));
            return values;
        }
        if (node.isArray()) {
            var values = new java.util.ArrayList<>();
            node.forEach(child -> values.add(sorted(child)));
            return values;
        }
        return JSON.convertValue(node, Object.class);
    }

    // 【補足】action が csi_original_activation_unavailable コードの RuntimeBrokerException で失敗することを確認する。
    private static void rejected(Runnable action) {
        assertEquals("csi_original_activation_unavailable", assertThrows(RuntimeBrokerException.class, action::run).getCode());
    }

    private static JsonNode fixture() {
        try {
            return JSON.readTree(fixtureBytes());
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    private static byte[] fixtureBytes() {
        try (var input = CsiNativeActivationProofTest.class.getResourceAsStream("/csi-native-activation-fixture.json")) {
            if (input == null) {
                throw new IllegalStateException("Native fixture is unavailable");
            }
            return input.readAllBytes();
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }
}
