package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.function.Supplier;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: CsiNativeActivationProof（TypeScript の managed セッションが CSI ボリュームに書いた
// ジャーナルを Java の Broker が再生・検証する証明器）について、テキストのみの会話 5 ターン分を通しで再生し、
//   - 入力（submitInput）→ チェックポイント → モデル試行（attempt）→ 出力確定 → ターン確定（settleTurn）の正しい順序
//   - 各リソース本文（入力ブロック、ルート、使用量 usage、メッセージ、チェックポイント状態）の内容検証
//   - 終端（terminal）証明: ワーカーを止める直前に書いた「未コミットの終端候補」を、確定済みの前段（predecessor）と
//     結び付けて検証する仕組み
// を確認するテスト。
// 【補足】フィクスチャ src/test/resources/csi-native-text-fixture.json の requests の並び:
//   [0] セッション作成（genesis）、[1] アクティベーション、[2]〜[31] 5 ターン分の会話、[32] 終端候補。
// フィクスチャは TypeScript 本番コードを動かして生成したもの（csi-native-text-turns.mjs 参照）。
// 【補足】多くの異常系テストは「ダイジェストを正しく計算し直した上で中身だけ変える」形を取る。
// ダイジェスト照合だけでなく、内容（意味）の検証まで行っていることを確かめるため。
// 【補足】このディレクトリはビルド/CI 対象外の保管用ソース（README.md 参照）。
class CsiNativeTextProofTest {
    // 【補足】original: 期待されるテナント/ワークスペース/セッションのプロビジョニング要求、
    // bodies/reader: リソース ID → 本文バイト列、writer: 書き手ワーカー ID、
    // genesis/activation: requests[0] と [1] から得た起点とアクティベーション（全テスト共通の前提）。
    private static final ObjectMapper JSON = new ObjectMapper();
    private final JsonNode fixture = fixture();
    private final JsonNode expected = fixture.path("expected");
    private final RuntimeProvisionRequest original = CsiFilesRetirementProfile.request(new ContextBinding(
            expected.path("sessionKey").path("tenantId").textValue(),
            expected.path("sessionKey").path("workspaceId").textValue(), 1, "unit-storage", ".",
            CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1), expected.path("cwd").textValue(),
            expected.path("sessionKey").path("sessionId").textValue());
    private final Map<String, byte[]> bodies = bodies();
    private final Function<JsonNode, byte[]> reader = ref -> bodies.get(ref.path("resourceId").textValue());
    private final String writer = expected.path("writerId").textValue();
    private final CsiNativeActivationProof.Genesis genesis = CsiNativeActivationProof.genesis(records(0), original, reader);
    private final CsiNativeActivationProof.Activation activation = CsiNativeActivationProof.activation(
            transaction(1), request(1), original, writer, genesis.definitionDigest(), null, reader);

    // 【補足】ユーザー入力ブロック（managed-input）の文法: [{"type":"text","text":"..."}] の配列のみ許可。
    // オブジェクト/空配列/null 要素/text 以外の type/空文字/数値 text/余計なフィールド/重複キー/後続トークン、
    // 不正 UTF-8、64 KiB 超を拒否する。
    @Test
    void sharedInputBlocksPreserveTheNativeArrayGrammar() throws Exception {
        var ref = java.util.stream.StreamSupport.stream(fixture.path("originalResources").spliterator(), false)
                .filter(value -> value.path("ref").path("kind").asText().equals("managed-input")).findFirst().orElseThrow().path("ref");
        byte[] bytes = reader.apply(ref);
        assertEquals(JSON.readTree(bytes), CsiNativeActivationProof.inputBlocks(bytes));
        for (String invalid : List.of("{}", "[]", "null", "[null]", "[{\"type\":\"image\",\"text\":\"x\"}]",
                "[{\"type\":\"text\",\"text\":\"\"}]", "[{\"type\":\"text\",\"text\":1}]",
                "[{\"type\":\"text\",\"text\":\"x\",\"extra\":true}]", "[{\"type\":\"text\",\"text\":\"x\",\"text\":\"y\"}]",
                "[{\"type\":\"text\",\"text\":\"x\"}] []")) {
            assertThrows(RuntimeBrokerException.class, () -> CsiNativeActivationProof.inputBlocks(invalid.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        }
        assertThrows(RuntimeBrokerException.class, () -> CsiNativeActivationProof.inputBlocks(new byte[] {(byte) 0xff}));
        assertThrows(RuntimeBrokerException.class, () -> CsiNativeActivationProof.inputBlocks(new byte[65537]));
    }

    // 【補足】終端候補（requests[32]、まだコミットされていない）を、確定済みの前段（prefix(32)、シーケンス 41）に対して
    // preparedTerminal で検証すると、terminal()（レコードを直接渡す版）と同じ証明が得られることを確認する。
    @Test
    void acceptsTheOriginalUncommittedTerminalCandidateAgainstTheSettledPrefix() {
        var proof = prepared(request(32));
        assertEquals(41, proof.predecessorSequence());
        assertEquals(42, proof.terminalSequence());
        assertEquals("fc17e89d-c50c-4b55-b69d-aa58659e7242", proof.lastRecordUuid());
        assertEquals(CsiNativeActivationProof.terminal(records(32), request(32), original, genesis, activation,
                prefix(32), 41, "941bb2c6-c5a2-4571-8856-6e8820365fa9",
                request(31).path("commitDigest").textValue(), reader), proof);
    }

    // 【補足】終端候補のメタデータの枠組み（期待リビジョン/シーケンス/レコード数、ダイジェスト、本文、ワークスペース ID）や、
    // 添付リソースの改変・欠落・重複をすべて拒否する。
    @Test
    void refusesUncommittedCandidateFramingAndResourceConflicts() {
        for (String field : List.of("expectedJournalRevision", "expectedCommittedSequence", "recordCount")) {
            ObjectNode changed = request(32).deepCopy();
            changed.put(field, changed.path(field).longValue() + 1);
            rejected(() -> prepared(changed));
        }
        for (String field : List.of("recordDigest", "recordBytesBase64", "workspaceId")) {
            ObjectNode changed = request(32).deepCopy();
            changed.put(field, "different");
            rejected(() -> prepared(changed));
        }
        for (String field : List.of("resourceId", "kind", "digest", "bytesBase64")) {
            ObjectNode changed = request(32).deepCopy();
            ((ObjectNode) changed.path("resources").get(0)).put(field, "different");
            rejected(() -> prepared(changed));
        }
        ObjectNode missing = request(32).deepCopy();
        missing.putArray("resources");
        rejected(() -> prepared(missing));
        ObjectNode duplicate = request(32).deepCopy();
        ((com.fasterxml.jackson.databind.node.ArrayNode) duplicate.path("resources"))
                .add(duplicate.path("resources").get(0).deepCopy());
        rejected(() -> prepared(duplicate));
    }

    // 【補足】前段＝prefix(32)、前段の最終シーケンス 41、前段最後のレコード UUID とコミットダイジェストを固定して
    // preparedTerminal を呼ぶヘルパー。
    private CsiNativeActivationProof.TerminalProof prepared(JsonNode metadata) {
        return CsiNativeActivationProof.preparedTerminal(metadata, original, genesis, activation, prefix(32), 32, 41,
                "941bb2c6-c5a2-4571-8856-6e8820365fa9", request(31).path("commitDigest").textValue());
    }

    // 【補足】正常系の通し再生: requests[2]〜[31] を順に advance し、
    //   - settleTurn のたびに入力・試行がクリアされ、最新チェックポイントが更新される（5 回）
    //   - それ以外の操作ではチェックポイントは変わらない（index 3 は初回チェックポイント作成なので除外）
    //   - 最後のチェックポイントは ckpt-41、再開位置はシーケンス 39
    // フィクスチャには、モデルの拒否（refusal）、小数を含む使用量、分割（chunked）メッセージが含まれる。
    // 終端候補 [32] は通常の advance では受け付けない（terminal 専用の経路で扱う）。
    @Test
    void acceptsUntouchedFiveTurnPrefixWithRefusalFractionalUsageAndChunkedMessage() {
        assertEquals(33, fixture.path("requests").size());
        assertEquals(46, bodies.size());
        int settlements = 0;
        var prefix = CsiNativeActivationProof.Prefix.empty();
        for (int index = 2; index < 32; index++) {
            var before = prefix;
            prefix = advance(index, prefix, reader);
            if ("settleTurn".equals(request(index).path("operation").textValue())) {
                settlements++;
                assertNull(prefix.input());
                assertNull(prefix.attempt());
                assertEquals(before.lastMessageId(), prefix.lastMessageId());
                assertEquals(request(index).path("latestCheckpointResourceId").textValue(), prefix.checkpointResourceId());
            } else if (index != 3) {
                assertEquals(before.checkpointResourceId(), prefix.checkpointResourceId());
            }
        }
        assertEquals(5, settlements);
        assertEquals("ckpt-41", prefix.checkpoint().state().path("identity").path("checkpointId").textValue());
        assertEquals(39, prefix.checkpoint().state().path("resume").path("throughSequence").longValue());
        assertTrue(prefix.usedIds().contains("198ae314-9da7-4d8c-a916-35313bb54ac6"));
        var completed = prefix;
        rejected(() -> advance(32, completed, reader));
    }

    // 【補足】本来は別トランザクション（6: 試行の出力確定、7: アシスタントメッセージ）を 1 つにまとめた
    // 「不可分（atomic）な最終出力」形式でも受理されることを確認する。contentDigest は TS と同じ規則
    // （"managed-final-output/1" + 試行 ID + 各参照）で計算する。
    // 結果として、ツール実行（Runtime の作業）をでっち上げず、tools は null、受領 receipts は 0 件のまま。
    @Test
    void acceptsAtomicFinalOutputWithoutInventingRuntimeWork() {
        var terminal = transaction(6).events().getFirst();
        var message = transaction(7).events().getFirst().deepCopy();
        ((ObjectNode) message.path("payload")).put("modelAttemptId", terminal.path("payload").path("attemptId").textValue());
        var payload = terminal.path("payload");
        var digest = JSON.createArrayNode().add("managed-final-output/1").add(payload.path("attemptId"));
        for (JsonNode ref : List.of(payload.path("routeRef"), payload.path("inputCheckpointRef"),
                payload.path("usageRef"), message.path("payload").path("contentRef"))) {
            digest.add(JSON.createArrayNode().add(ref.path("resourceId")).add(ref.path("kind"))
                    .add(ref.path("schemaVersion")).add(ref.path("byteLength")).add(ref.path("digest")));
        }
        ObjectNode metadata = request(6).deepCopy();
        metadata.put("contentDigest", CsiNativeActivationProof.sha256(CsiNativeActivationProof.utf8(digest.toString())));
        // Derived atomic framing, retaining the original route, usage and assistant body bytes.
        // 元の経路、使用量、アシスタントメッセージの本体のバイト列を
        // 保持したまま、不可分な処理単位の枠組みを導出する。
        var after = CsiNativeActivationProof.advance(new CsiNativeActivationProof.Transaction(List.of(terminal, message),
                transaction(7).lastRecordUuid()), metadata, original, writer, genesis, activation,
                metadata.path("expectedJournalRevision").longValue(), metadata.path("expectedCommittedSequence").longValue(),
                prefix(6), reader);
        assertTrue(after.assistantCommitted());
        assertTrue(after.checkpoint().state().path("tools").isNull());
        assertEquals(message.path("payload").path("contentRef"), after.attempt().finalMessageRef());
        assertEquals(0, after.receipts().size());
    }

    // 【補足】順序違反の拒否: チェックポイント前のメッセージ、出力確定前のアシスタントメッセージ、
    // 試行開始の重複、既に処理済みのトランザクションの再適用など。
    @Test
    void refusesMessageBeforeCheckpointAssistantBeforeTerminalAndDuplicateStart() {
        rejected(() -> advance(4, prefix(3), reader));
        rejected(() -> advance(7, prefix(6), reader));
        rejected(() -> advance(5, prefix(6), reader));
        rejected(() -> advance(7, prefix(8), reader));
        rejected(() -> advance(9, prefix(8), reader));
    }

    // 【補足】メッセージ本文（ChatRecord）の改変を拒否: プロンプト ID・親 UUID・type・セッション ID・cwd・version、
    // ユーザー入力テキスト、モデル名、テキストのみの会話に functionCall パーツを混ぜること。
    @Test
    void refusesDifferentPromptParentRoleAndUnsupportedPartsWithMatchingBodyDigest() throws IOException {
        for (String field : List.of("daemonPromptId", "parentUuid", "type", "sessionId", "cwd", "version")) {
            mutatedBody(4, "contentRef", record -> record.put(field, "different"));
        }
        mutatedBody(4, "contentRef", record -> ((ObjectNode) record.path("message").path("parts").get(0))
                .put("text", "different text"));
        mutatedBody(7, "contentRef", record -> record.put("model", "different-model"));
        mutatedBody(7, "contentRef", record -> ((ObjectNode) record.path("message").path("parts").get(0))
                .putObject("functionCall"));
    }

    // 【補足】試行のルート（turnId、予算 budget）、使用量（モデル名、attempts 配列）、ターン結果（state）、
    // チェックポイント状態（カバー済みシーケンス、前チェックポイント、入力ダイジェスト、再開用の最終 UUID、initialTurn の型）の
    // 改変を拒否する。
    @Test
    void refusesWrongAttemptRouteUsageAndFullCheckpointStateWithMatchingBodyDigest() throws IOException {
        mutatedBody(5, "routeRef", route -> route.put("turnId", "different"));
        mutatedBody(5, "routeRef", route -> ((ObjectNode) route.path("budget")).put("promptId", "different"));
        mutatedBody(5, "routeRef", route -> ((ObjectNode) route.path("budget")).put("budget", 10));
        mutatedBody(6, "usageRef", usage -> usage.put("model", "different-model"));
        mutatedBody(6, "usageRef", usage -> usage.putArray("attempts"));
        mutatedBody(8, "resultRef", result -> ((ObjectNode) result.path("systemPayload")).put("state", "error"));
        mutatedBody(8, "stateRef", state -> ((ObjectNode) state.path("identity")).put("coveredSequence", 10));
        mutatedBody(8, "stateRef", state -> ((ObjectNode) state.path("identity")).put("previousCheckpointId", "ckpt-3"));
        mutatedBody(8, "stateRef", state -> ((ObjectNode) state.path("identity")).put("inputDigest", "different"));
        mutatedBody(8, "stateRef", state -> ((ObjectNode) state.path("resume").path("recording"))
                .put("lastCompletedUuid", "invented"));
        mutatedBody(8, "stateRef", state -> ((ObjectNode) state.path("resume")).put("initialTurn", 0.0));
    }

    // 【補足】以下 4 つは使用量（usage）の contextWindowSize（モデルのコンテキストウィンドウ長）の扱い:
    //   - 旧形式（フィールドなし）は受理
    //   - 現行形式は「JS の安全な正整数」なら受理（200000.0 や 8.192e3 のように値が整数なら表記は問わない）。
    //     結果の Prefix は旧形式と同一（この値は証明の状態に影響しない）
    //   - null / 0 / 負数 / 小数 / 文字列 / 2^53 は拒否
    //   - 未知フィールドはどちらの形式でも拒否
    @Test
    void acceptsLegacyUsageWithoutContextWindowMetadata() throws IOException {
        JsonNode usageRef = transaction(6).events().getFirst().path("payload").path("usageRef");
        JsonNode usage = JSON.readTree(reader.apply(usageRef));
        assertNull(usage.path("attempts").get(0).get("contextWindowSize"));
        assertEquals("output_committed", advance(6, prefix(6), reader).attempt().stage());
    }

    @ParameterizedTest
    @ValueSource(strings = {"1", "200000", "9007199254740991", "200000.0", "8.192e3"})
    void acceptsCurrentProducerUsageWithPositiveSafeIntegerContextWindow(String encoded) throws IOException {
        JsonNode contextWindowSize = JSON.readTree(encoded);
        var legacy = advance(6, prefix(6), reader);
        var current = assertDoesNotThrow(() -> changedBody(6, "usageRef", usage ->
                ((ObjectNode) usage.path("attempts").get(0)).set("contextWindowSize", contextWindowSize)).get());
        assertEquals(legacy, current);
    }

    @ParameterizedTest
    @ValueSource(strings = {"null", "0", "-1", "1.5", "200000.5", "\"200000\"", "9007199254740992"})
    void refusesInvalidContextWindowMetadata(String encoded) throws IOException {
        JsonNode invalid = JSON.readTree(encoded);
        mutatedBody(6, "usageRef", usage ->
                ((ObjectNode) usage.path("attempts").get(0)).set("contextWindowSize", invalid));
    }

    @Test
    void refusesUnknownUsageFieldsWithAndWithoutContextWindowMetadata() throws IOException {
        mutatedBody(6, "usageRef", usage -> ((ObjectNode) usage.path("attempts").get(0)).put("unknown", 1));
        mutatedBody(6, "usageRef", usage -> ((ObjectNode) usage.path("attempts").get(0))
                .put("contextWindowSize", 200000).put("unknown", 1));
    }

    // 【補足】分割（chunked）メッセージ（27 件目）の検証:
    //   1. 最初のチャンク本文が読めない（null）→ 拒否
    //   2. マニフェスト内のチャンク順序を入れ替える → 拒否
    //   3. チャンクを不正 UTF-8 に壊し、マニフェストと参照のダイジェストを合わせ直しても → 拒否
    @Test
    void refusesMissingOrReorderedChunkPartsAndInvalidUtf8() throws IOException {
        var tx = transaction(27);
        JsonNode manifestRef = tx.events().getFirst().path("payload").path("contentRef");
        JsonNode manifest = JSON.readTree(reader.apply(manifestRef));
        String first = manifest.path("parts").get(0).path("resourceId").textValue();
        rejected(() -> advance(27, prefix(27), ref -> first.equals(ref.path("resourceId").textValue()) ? null : reader.apply(ref)));
        mutatedBody(27, "contentRef", body -> {
            var parts = (com.fasterxml.jackson.databind.node.ArrayNode) body.path("parts");
            JsonNode firstPart = parts.remove(0);
            parts.add(firstPart);
        });
        byte[] broken = reader.apply(manifest.path("parts").get(0)).clone();
        broken[0] = (byte) 0xff;
        ObjectNode changedManifest = manifest.deepCopy();
        ((ObjectNode) changedManifest.path("parts").get(0)).put("digest", CsiNativeActivationProof.sha256(broken));
        byte[] manifestBytes = JSON.writeValueAsBytes(changedManifest);
        ObjectNode changedRef = (ObjectNode) manifestRef;
        changedRef.put("byteLength", manifestBytes.length).put("digest", CsiNativeActivationProof.sha256(manifestBytes));
        String manifestId = changedRef.path("resourceId").textValue();
        rejected(() -> CsiNativeActivationProof.advance(tx, request(27), original, writer, genesis, activation, request(27).path("expectedJournalRevision").longValue(),
                request(27).path("expectedCommittedSequence").longValue(), prefix(27), ref -> {
                    String resourceId = ref.path("resourceId").textValue();
                    return first.equals(resourceId) ? broken : manifestId.equals(resourceId) ? manifestBytes : reader.apply(ref);
                }));
    }

    // 【補足】ターン確定（8 件目、複数イベントで 1 トランザクション）をイベント単位に分割したものや、
    // 同じ内容を commitCheckpoint 単独操作として出したものは拒否する（確定は不可分であるべき）。
    @Test
    void refusesSplitSettlementAndStandaloneLaterCheckpoint() {
        var complete = transaction(8);
        for (JsonNode event : complete.events()) {
            var split = new CsiNativeActivationProof.Transaction(List.of(event), complete.lastRecordUuid());
            rejected(() -> CsiNativeActivationProof.advance(split, request(8), original, writer, genesis,
                    activation, request(8).path("expectedJournalRevision").longValue(), 8, prefix(8), reader));
        }
        ObjectNode standalone = request(8).deepCopy();
        standalone.put("operation", "commitCheckpoint");
        rejected(() -> CsiNativeActivationProof.advance(complete, standalone, original, writer, genesis,
                activation, standalone.path("expectedJournalRevision").longValue(), 8, prefix(8), reader));
    }

    // 【補足】終端証明（TerminalProof）の正常系と防御的コピーの検証:
    //   1. 前段のアクティベーション/Prefix/シーケンス 41/最終 UUID/コミットダイジェストと、終端シーケンス 42 を保持する
    //   2. boundaryRef（終端時点の境界情報）を取り出して書き換えても、証明内部の値は変わらない
    //   3. 終端トランザクションをアクティベーションや通常の advance として扱うことはできない
    //   4. 元の activation / Prefix の JSON を後から書き換えても、証明が保持する値は影響を受けない
    // Jackson の JsonNode は可変（mutable）なので、record に入れても中身を書き換えられる。それを防ぐため
    // 証明はディープコピーを保持・返却している、ということの確認。
    @Test
    void acceptsOriginalTerminalAsFactAndRetainsSettledPredecessor() {
        var settled = prefix(32);
        var proof = terminal(records(32), request(32), activation, settled, reader);
        assertEquals(activation, proof.predecessorActivation());
        assertEquals(settled, proof.predecessorPrefix());
        assertEquals(41, proof.predecessorSequence());
        assertEquals("941bb2c6-c5a2-4571-8856-6e8820365fa9", proof.predecessorLastRecordUuid());
        assertEquals(request(31).path("commitDigest").textValue(), proof.predecessorCommitDigest());
        assertEquals(42, proof.terminalSequence());
        assertEquals("fc17e89d-c50c-4b55-b69d-aa58659e7242", proof.lastRecordUuid());
        JsonNode ref = proof.boundaryRef();
        ((ObjectNode) ref).put("digest", "changed");
        assertEquals("0c89c0851c49d8ce264f4359c8c7da89703971df8c5f4ef9b870a9612983180e",
                proof.boundaryRef().path("digest").textValue());
        rejected(() -> CsiNativeActivationProof.activation(transaction(32), request(32), original,
                writer, genesis.definitionDigest(), activation, reader));
        rejected(() -> advance(32, settled, reader));
        var savedActivation = proof.predecessorActivation();
        var savedPrefix = proof.predecessorPrefix();
        ((ObjectNode) activation.installRef()).put("digest", "changed source");
        ((ObjectNode) settled.checkpoint().state()).put("changed", true);
        ((ObjectNode) proof.predecessorActivation().installRef()).put("digest", "changed accessor");
        ((ObjectNode) proof.predecessorPrefix().checkpoint().state()).put("changed", true);
        assertEquals(savedActivation, proof.predecessorActivation());
        assertEquals(savedPrefix, proof.predecessorPrefix());
    }

    // 【補足】TerminalProof を直接構築した場合でも、渡した Prefix 内の入れ子の可変オブジェクト
    // （PendingBatch、FileHistory、ToolIntent、ToolReceipt、usedIds の Set など）がすべてスナップショットとして
    // 切り離されることを確認する。元オブジェクトや取得した値を書き換えても、証明内の値は元のまま。
    @Test
    void terminalSnapshotIsolatesConstructedHistoricalGraphWithoutGrantingHistoryAuthority() {
        ObjectNode mutable = JSON.createObjectNode().put("value", "original");
        var batch = new CsiNativeActivationProof.PendingBatch("message", mutable,
                List.of(new CsiNativeActivationProof.FunctionCall("call", "tool", mutable, 0, 0)));
        var frozen = new CsiNativeActivationProof.FrozenBatch(mutable, mutable, List.of(mutable), 1, 2);
        var historical = new CsiNativeActivationProof.Prefix(null,
                new CsiNativeActivationProof.Checkpoint(mutable, mutable), "message", null, false, null,
                new java.util.HashSet<>(List.of("used")), null,
                Map.of("batch", new CsiNativeActivationProof.OriginalBatch("prompt", batch)),
                new CsiNativeActivationProof.FileHistory(mutable, mutable, Map.of("batch", frozen)),
                Map.of("intent", new CsiNativeActivationProof.ToolIntent(mutable, 1, 1, "digest")),
                Map.of("receipt", new CsiNativeActivationProof.ToolReceipt(mutable, mutable, 1, 1, 1)), 0);
        var proof = new CsiNativeActivationProof.TerminalProof(activation, historical, mutable,
                41, "941bb2c6-c5a2-4571-8856-6e8820365fa9", "digest", 42,
                "fc17e89d-c50c-4b55-b69d-aa58659e7242");
        var saved = proof.predecessorPrefix();
        mutable.put("value", "source changed");
        historical.usedIds().add("source changed");
        var returned = proof.predecessorPrefix();
        returned.usedIds().add("accessor changed");
        ((ObjectNode) returned.batches().get("batch").batch().calls().getFirst().args()).put("value", "changed");
        ((ObjectNode) returned.fileHistory().batches().get("batch").invocations().getFirst()).put("value", "changed");
        ((ObjectNode) returned.intents().get("intent").payload()).put("value", "changed");
        ((ObjectNode) returned.receipts().get("receipt").body()).put("value", "changed");
        assertEquals(saved, proof.predecessorPrefix());
        assertEquals("original", proof.boundaryRef().path("value").textValue());
    }

    // 【補足】終端イベントは「閉じた（closed）」形式: event / payload / subject / boundaryRef のどのフィールドを
    // 消しても、未知フィールドを足しても拒否。activationId・workerId・phase・epoch・期限・installRef・renewalSeq・
    // subject の各値、kind・eventId・occurredAt、boundaryRef の kind / schemaVersion の改変も拒否する。
    // changedTerminal がダイジェストを再計算するので、枠組み（frame）は正しいまま内容だけが違う状態になる。
    @Test
    void refusesTerminalClosedEventPayloadSubjectAndReferenceFieldsWithValidFrame() throws IOException {
        for (String section : List.of("event", "payload", "subject", "boundaryRef")) {
            ObjectNode source = terminalSection((ObjectNode) records(32).getFirst().path("managedSession"), section);
            for (String field : java.util.stream.StreamSupport.stream(
                    java.util.Spliterators.spliteratorUnknownSize(source.fieldNames(), 0), false).toList()) {
                changedTerminal(event -> terminalSection(event, section).remove(field), metadata -> { }, null);
            }
            changedTerminal(event -> terminalSection(event, section).put("unknown", true), metadata -> { }, null);
        }
        for (String field : List.of("activationId", "workerId", "phase")) {
            changedTerminal(event -> ((ObjectNode) event.path("payload")).put(field, "different"), metadata -> { }, null);
        }
        for (String field : List.of("epoch", "expiresAt", "leaseDurationMs")) {
            changedTerminal(event -> ((ObjectNode) event.path("payload")).put(field, 2), metadata -> { }, null);
        }
        changedTerminal(event -> ((ObjectNode) event.path("payload")).putObject("installRef"), metadata -> { }, null);
        changedTerminal(event -> ((ObjectNode) event.path("payload")).put("renewalSeq", 1), metadata -> { }, null);
        for (String field : List.of("type", "scopeId", "activationId")) {
            changedTerminal(event -> ((ObjectNode) event.path("payload").path("subject")).put(field, "different"), metadata -> { }, null);
        }
        changedTerminal(event -> ((ObjectNode) event.path("payload").path("subject")).put("epoch", 2), metadata -> { }, null);
        for (String field : List.of("kind", "eventId")) {
            changedTerminal(event -> event.put(field, "different"), metadata -> { }, null);
        }
        changedTerminal(event -> event.put("occurredAt", -1), metadata -> { }, null);
        changedTerminal(event -> ((ObjectNode) event.path("payload").path("boundaryRef")).put("kind", "managed-root"), metadata -> { }, null);
        changedTerminal(event -> ((ObjectNode) event.path("payload").path("boundaryRef")).put("schemaVersion", 2), metadata -> { }, null);
    }

    // 【補足】終端メタデータ（操作名、コマンド ID、ダイジェスト、書き手、世代、エポック、シーケンス等）の改変、
    // 前段 Prefix が未完了（チェックポイントなし、入力/試行/ストリーム/保留バッチが残っている）、
    // 後継アクティベーション（エポック 2）での終端、前段シーケンスや前段 UUID の食い違いを拒否する。
    // Prefix は JSON に変換 → 1 フィールド差し替え → record に戻す、という手順で改変版を作っている。
    @Test
    void refusesTerminalMetadataAndPredecessorConflictsWithValidFrame() throws IOException {
        for (String field : List.of("operation", "commandId", "contentDigest", "writerId", "previousCommitDigest")) {
            changedTerminal(event -> { }, metadata -> metadata.put(field, "different"), null);
        }
        for (String field : List.of("writerGeneration", "activationEpoch", "firstSequence", "lastSequence", "eventCount")) {
            changedTerminal(event -> { }, metadata -> metadata.put(field, 2), null);
        }
        changedTerminal(event -> { }, metadata -> metadata.put("latestCheckpointResourceId", "checkpoint"), null);
        for (String field : List.of("checkpoint", "input", "attempt", "stream", "pendingBatch")) {
            ObjectNode changed = JSON.valueToTree(prefix(32));
            changed.set(field, switch (field) {
                case "checkpoint" -> JSON.nullNode();
                case "input" -> JSON.valueToTree(prefix(5).input());
                case "attempt" -> JSON.valueToTree(prefix(6).attempt());
                case "stream" -> JSON.valueToTree(new CsiNativeActivationProof.Stream("message", 1, "text"));
                default -> JSON.valueToTree(new CsiNativeActivationProof.PendingBatch("message", JSON.createObjectNode(), List.of()));
            });
            var incomplete = JSON.treeToValue(changed, CsiNativeActivationProof.Prefix.class);
            rejected(() -> terminal(records(32), request(32), activation, incomplete, reader));
        }
        var successor = new CsiNativeActivationProof.Activation(activation.activationId(), writer,
                activation.installRef(), activation.leaseDurationMs(), activation.expiresAt(), 0, 2, 3);
        rejected(() -> terminal(records(32), request(32), successor, prefix(32), reader));
        rejected(() -> CsiNativeActivationProof.terminal(records(32), request(32), original, genesis,
                activation, prefix(32), 40, records(31).getLast().path("uuid").textValue(),
                request(31).path("commitDigest").textValue(), reader));
        rejected(() -> CsiNativeActivationProof.terminal(records(32), request(32), original, genesis,
                activation, prefix(32), 41, records(32).getLast().path("uuid").textValue(),
                request(31).path("commitDigest").textValue(), reader));
    }

    // 【補足】boundaryRef が指す境界本文の検証: 必須フィールドの欠落/値の変更/未知フィールド、
    // 後続 JSON、重複キー、16 KiB 超、不正 UTF-8、空バイト列、本文が読めない場合をすべて拒否する。
    @Test
    void refusesTerminalBoundaryGrammarAndBytesWithMatchingReferenceAndFrame() throws IOException {
        JsonNode ref = records(32).getFirst().path("managedSession").path("payload").path("boundaryRef");
        ObjectNode originalBody = (ObjectNode) JSON.readTree(reader.apply(ref));
        for (String field : List.of("version", "activationId", "epoch", "committedSequence", "lastRecordUuid")) {
            ObjectNode missing = originalBody.deepCopy();
            missing.remove(field);
            changedTerminal(event -> { }, metadata -> { }, JSON.writeValueAsBytes(missing));
            ObjectNode wrong = originalBody.deepCopy();
            wrong.put(field, "different");
            changedTerminal(event -> { }, metadata -> { }, JSON.writeValueAsBytes(wrong));
        }
        ObjectNode unknown = originalBody.deepCopy();
        unknown.put("unknown", true);
        changedTerminal(event -> { }, metadata -> { }, JSON.writeValueAsBytes(unknown));
        String body = new String(reader.apply(ref), java.nio.charset.StandardCharsets.UTF_8);
        for (byte[] bytes : List.of(
                (body + "{}").getBytes(java.nio.charset.StandardCharsets.UTF_8),
                body.replace("\"version\":1", "\"version\":1,\"version\":1").getBytes(java.nio.charset.StandardCharsets.UTF_8),
                (body + " ".repeat(16 * 1024)).getBytes(java.nio.charset.StandardCharsets.UTF_8),
                new byte[] {(byte) 0xff}, new byte[0])) {
            changedTerminal(event -> { }, metadata -> { }, bytes);
        }
        rejected(() -> terminal(records(32), request(32), activation, prefix(32), ignored -> null));
    }

    // 【補足】終端トランザクション（requests[32]）の改ざん版を作り、拒否されることを確認するヘルパー:
    //   1. イベントレコード・マーカーレコード・メタデータをコピー
    //   2. boundaryBytes があれば、boundaryRef の長さとダイジェストをそれに合わせる
    //   3. changeEvent / changeMetadata で任意の改変を加える
    //   4. eventsDigest → マーカーの全フィールド → commitDigest の順に再計算し、枠組みの整合性を回復させる
    //   5. terminal() を呼んで csi_original_activation_unavailable になることを確認
    private void changedTerminal(java.util.function.Consumer<ObjectNode> changeEvent,
            java.util.function.Consumer<ObjectNode> changeMetadata, byte[] boundaryBytes) throws IOException {
        ObjectNode eventRecord = records(32).getFirst().deepCopy();
        ObjectNode markerRecord = records(32).getLast().deepCopy();
        ObjectNode event = (ObjectNode) eventRecord.path("managedSession");
        ObjectNode metadata = request(32).deepCopy();
        String resourceId = event.path("payload").path("boundaryRef").path("resourceId").textValue();
        if (boundaryBytes != null) {
            ((ObjectNode) event.path("payload").path("boundaryRef")).put("byteLength", boundaryBytes.length)
                    .put("digest", CsiNativeActivationProof.sha256(boundaryBytes));
        }
        changeEvent.accept(event);
        changeMetadata.accept(metadata);
        metadata.put("eventsDigest", CsiNativeActivationProof.sha256(CsiNativeActivationProof.canonical(
                JSON.createArrayNode().add(event)).getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        ObjectNode marker = (ObjectNode) markerRecord.path("managedSession");
        marker.fieldNames().forEachRemaining(field -> marker.set(field, metadata.get(field)));
        metadata.put("commitDigest", CsiNativeActivationProof.sha256(CsiNativeActivationProof.canonical(marker)
                .getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        rejected(() -> terminal(List.of(eventRecord, markerRecord), metadata, activation, prefix(32),
                ref -> boundaryBytes != null && resourceId.equals(ref.path("resourceId").textValue())
                        ? boundaryBytes : reader.apply(ref)));
    }

    // 【補足】section 名（event / payload / subject / boundaryRef）に対応する終端イベント内の JSON オブジェクトを返す。
    private static ObjectNode terminalSection(ObjectNode event, String section) {
        return (ObjectNode) switch (section) {
            case "event" -> event;
            case "payload" -> event.path("payload");
            default -> event.path("payload").path(section);
        };
    }

    private CsiNativeActivationProof.TerminalProof terminal(List<JsonNode> terminalRecords, JsonNode metadata,
            CsiNativeActivationProof.Activation previous, CsiNativeActivationProof.Prefix settled,
            Function<JsonNode, byte[]> resources) {
        return CsiNativeActivationProof.terminal(terminalRecords, metadata, original, genesis, previous, settled,
                41, records(31).getLast().path("uuid").textValue(), request(31).path("commitDigest").textValue(), resources);
    }

    // 【補足】index 件目のトランザクションで、field（contentRef / routeRef / usageRef / resultRef / stateRef）が指す
    // 本文を change で改変し、再生が拒否されることを確認する。
    private void mutatedBody(int index, String field, java.util.function.Consumer<ObjectNode> change) throws IOException {
        rejected(changedBody(index, field, change)::get);
    }

    // 【補足】改変した本文で再生する処理を Supplier（遅延実行）として返す。手順:
    //   1. 対象イベント（stateRef は 2 番目のイベント、それ以外は 1 番目）の参照を取り出す
    //   2. 本文を改変し、参照の byteLength / digest を新しい本文に合わせる
    //   3. routeRef / resultRef はメタデータの contentDigest にも直結するので合わせる
    //   4. 改変した resourceId の読み出しだけ新しいバイト列を返す reader で advance する
    private Supplier<CsiNativeActivationProof.Prefix> changedBody(int index, String field,
            java.util.function.Consumer<ObjectNode> change) throws IOException {
        var tx = transaction(index);
        JsonNode event = tx.events().get(field.equals("stateRef") ? 1 : 0);
        ObjectNode ref = (ObjectNode) event.path("payload").path(field);
        ObjectNode body = (ObjectNode) JSON.readTree(reader.apply(ref));
        change.accept(body);
        byte[] bytes = JSON.writeValueAsBytes(body);
        ref.put("byteLength", bytes.length).put("digest", CsiNativeActivationProof.sha256(bytes));
        ObjectNode metadata = request(index).deepCopy();
        if (field.equals("routeRef") || field.equals("resultRef")) {
            metadata.put("contentDigest", ref.path("digest").textValue());
        }
        String changedId = ref.path("resourceId").textValue();
        // Original transaction framing is parsed before rebinding the derived semantic body/ref.
        // 元のトランザクションの枠組みを解析してから、
        // そこから導出した意味上の本体と参照を結び直す。
        return () -> CsiNativeActivationProof.advance(tx, metadata, original, writer, genesis, activation, metadata.path("expectedJournalRevision").longValue(),
                metadata.path("expectedCommittedSequence").longValue(), prefix(index),
                candidate -> changedId.equals(candidate.path("resourceId").textValue()) ? bytes : reader.apply(candidate));
    }

    // 【補足】requests[2]〜[exclusive-1] を順に再生した Prefix を返す（[0] genesis と [1] activation はフィールドで処理済み）。
    private CsiNativeActivationProof.Prefix prefix(int exclusive) {
        var prefix = CsiNativeActivationProof.Prefix.empty();
        for (int index = 2; index < exclusive; index++) {
            prefix = advance(index, prefix, reader);
        }
        return prefix;
    }

    private CsiNativeActivationProof.Prefix advance(int index, CsiNativeActivationProof.Prefix prefix,
            Function<JsonNode, byte[]> resources) {
        return CsiNativeActivationProof.advance(transaction(index), request(index), original, writer, genesis,
                activation, request(index).path("expectedJournalRevision").longValue(), request(index).path("expectedCommittedSequence").longValue(), prefix, resources);
    }

    private CsiNativeActivationProof.Transaction transaction(int index) {
        return CsiNativeActivationProof.transaction(records(index), request(index), original,
                records(index - 1).getLast().path("uuid").textValue());
    }

    private List<JsonNode> records(int index) {
        return CsiNativeActivationProof.records(Base64.getDecoder().decode(request(index).path("recordBytesBase64").textValue()));
    }

    private JsonNode request(int index) {
        return fixture.path("requests").get(index);
    }

    // 【補足】フィクスチャの originalResources を resourceId → 本文バイト列に変換する。
    // 同時に SHA-256 と長さが参照どおりであることも確認し、フィクスチャの破損を検出する。
    private Map<String, byte[]> bodies() {
        Map<String, byte[]> result = new HashMap<>();
        for (JsonNode resource : fixture.path("originalResources")) {
            byte[] bytes = Base64.getDecoder().decode(resource.path("bytesBase64").textValue());
            assertEquals(resource.path("ref").path("digest").textValue(), CsiNativeActivationProof.sha256(bytes));
            assertEquals(resource.path("ref").path("byteLength").longValue(), bytes.length);
            result.put(resource.path("ref").path("resourceId").textValue(), bytes);
        }
        return result;
    }

    private static JsonNode fixture() {
        try (var stream = CsiNativeTextProofTest.class.getResourceAsStream("/csi-native-text-fixture.json")) {
            if (stream == null) {
                throw new IllegalStateException("Original native text fixture is unavailable");
            }
            return JSON.readTree(stream);
        } catch (IOException error) {
            throw new IllegalStateException(error);
        }
    }

    private static void rejected(Runnable action) {
        assertEquals("csi_original_activation_unavailable", assertThrows(RuntimeBrokerException.class, action::run).getCode());
    }
}
