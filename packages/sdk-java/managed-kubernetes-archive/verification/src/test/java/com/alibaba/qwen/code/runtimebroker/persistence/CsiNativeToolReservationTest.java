package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.qwen.code.runtimebroker.CsiFilesRetirementProfile;
import com.alibaba.qwen.code.runtimebroker.CsiNativeActivationProof;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchemaTime;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

// 【補足】このファイルの役割: CsiNativeToolReservation（persistence/.../CsiNativeToolReservation.java）の単体テスト。
// CsiNativeToolReservation は「元のアシスタント（モデル）が出した関数呼び出し（functionCall）に対して、
// ツール実行レコード（ma_tool_execution）とその入力/定義リソース（ma_resource）を予約・検証する」処理で、
// 実行の許可そのものではなく「割り当ての証拠」を扱う。主な検証対象:
// - qualify/qualifyRelated: 実行レコード・入力バイト列・ツール定義の「組（tuple）」が保留中バッチの呼び出しと一致するか。
// - prepare/inventory/complete/read: H2 上での予約行の作成・一覧・完全性チェック・現在バッチの読み出し。
// - preflightHistory/preflightNative: ファイル履歴や toolIntent 確定前に、リソースを PUBLISHED → REFERENCED に昇格する前検証。
// テストデータは resources の csi-native-function-parts-baseline.json（モデル応答の parts、関数呼び出しは 3 件）と
// csi-native-file-declarations.json（read_file 等のツール定義）。
// 用語: tuple = (ToolExecutionRecord, 入力バイト列, ツール定義バイト列)、Prefix = 検証済み会話状態。
/** Tuple-validation units only; the supplied prefix does not prove native SQL admission. （組の検証だけを扱う単体テスト。渡された先頭部分で、ネイティブ SQL 側の受け入れを証明することはできない。） */
class CsiNativeToolReservationTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String SESSION = "550e8400-e29b-41d4-a716-446655440001";
    private static final String PROMPT = "550e8400-e29b-41d4-a716-446655440002";
    private static final String BATCH = "550e8400-e29b-41d4-a716-446655440003";
    private final RuntimeProvisionRequest request = CsiFilesRetirementProfile.request(new ContextBinding(
            "tenant", "workspace", 1, "storage", ".", CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1), "/workspace", SESSION);
    private final JdbcCsiFilesRetirementGuard.Original original = new JdbcCsiFilesRetirementGuard.Original(request,
            "binding", 1, RuntimeBindingRecord.State.READY, false, 1, 2L);

    // 【補足】復旧用に保存された JSON 文字列（recoveryBytes）は、パース前に 64 KiB（65536 バイト）以内に制限され、
    // 曖昧な JSON（末尾の余分な空白・2 つの値・重複キー・空文字・不正なサロゲート文字・null）を拒否することを検証する。
    // exact はちょうど 65536 バイトになるよう調整した境界値。
    @Test
    void recoveryStoredBytesAreBoundedBeforeParsingAndRejectAmbiguousJson() {
        String exact = "{\"text\":\"" + "x".repeat(65525) + "\"}";
        assertEquals(65536, CsiNativeToolReservation.recoveryBytes(exact).length);
        for (String value : new String[] {exact + " ", "{} {}", "{\"x\":1,\"x\":1}", "", "{\"x\":\"\ud800\"}"}) {
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.recoveryBytes(value));
        }
        assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.recoveryBytes(null));
    }

    // 【補足】復旧時の所有者情報（writerId・writerGeneration・activationId・activationEpoch）は、
    // 古い checkpoint ではなく「現在インストールされているアクティベーション」と一致する必要があることを検証する。
    // 各フィールドの値違い・欠落、余分なキー（checkpointId）の追加はすべて拒否される。
    @Test
    void recoveryOwnerMatchesTheInstalledActivationRatherThanTheOldCheckpoint() {
        var activation = new CsiNativeActivationProof.Activation(SESSION, PROMPT, JSON.createObjectNode(), 60000,
                Long.MAX_VALUE, 0, 2, 3);
        var head = new JdbcCsiActivationAdmission.NativeHead(1, 1, "digest", CsiNativeActivationProof.Prefix.empty(),
                Long.MAX_VALUE, Long.MAX_VALUE, activation);
        Map<String, Object> owner = Map.of("writerId", PROMPT, "writerGeneration", 3, "activationId", SESSION, "activationEpoch", 2);
        assertDoesNotThrow(() -> head.requireRecoveryOwner(owner));
        for (String field : owner.keySet()) {
            var changed = new HashMap<>(owner);
            changed.put(field, field.endsWith("Id") ? BATCH : 1);
            assertThrows(RuntimeException.class, () -> head.requireRecoveryOwner(changed));
            changed.remove(field);
            assertThrows(RuntimeException.class, () -> head.requireRecoveryOwner(changed));
        }
        var extra = new HashMap<>(owner);
        extra.put("checkpointId", BATCH);
        assertThrows(RuntimeException.class, () -> head.requireRecoveryOwner(extra));
    }

    // 【補足】プロバイダーが返す関数呼び出し ID は UUID とは限らない（例: owned-provider-nonuuid-0）。
    // parts は 5 件で、そのうち index 2〜4 が関数呼び出し。ID をそのまま保持し、partIndex には
    // parts 配列全体での位置（2,3,4）が入ることを確認する。ID を正規化・採番し直すと元の応答と照合できなくなる。
    @Test
    void tupleValidationRetainsObservedNonUuidFunctionIdsAndFullPartPositions() throws Exception {
        JsonNode parts = capturedParts();
        var prefix = prefix(parts);
        assertEquals(5, parts.size());
        for (int index = 0; index < 3; index++) {
            var tuple = tuple(prefix, index);
            assertDoesNotThrow(() -> CsiNativeToolReservation.qualify(original, prefix, tuple.execution(), tuple.input(), tuple.definition()));
            assertEquals(index + 2, tuple.execution().getReference().get("partIndex"));
            assertEquals("owned-provider-nonuuid-" + index, tuple.execution().getReference().get("functionCallId"));
        }
    }

    // 【補足】バッチ内の 1 件（2 番目の呼び出し、file_path="."）が拒否済みになっても、残り（ordinal 0 と 2）は
    // 引き続き検証に通ることを確認する。「拒否済み ID 集合」は進捗であってバッチの同一性ではないため、
    // それが変わっただけで別バッチ扱いにしてはいけない。
    @Test
    void qualifiesSurvivingCallsWithoutTreatingRefusalProgressAsBatchIdentity() throws Exception {
        var parts = capturedParts();
        ((ObjectNode) parts.get(3).path("functionCall").path("args")).put("file_path", ".");
        var before = prefix(parts);
        var pending = before.pendingBatch();
        var refused = pending.calls().get(1);
        assertEquals("CSI file input is invalid.", com.alibaba.qwen.code.runtimebroker.CsiNativeToolContent.refusalReason(request, refused));
        var after = new CsiNativeActivationProof.Prefix(before.input(), before.checkpoint(), before.lastMessageId(),
                before.attempt(), before.assistantCommitted(), before.stream(), before.usedIds(),
                new CsiNativeActivationProof.PendingBatch(pending.messageId(), pending.contentRef(), pending.calls(),
                        Set.of(refused.id())),
                before.batches(), before.fileHistory(), before.intents(), before.receipts(), before.nextDeltaOrdinal());
        for (int index : List.of(0, 2)) {
            var tuple = tuple(after, index);
            assertDoesNotThrow(() -> CsiNativeToolReservation.qualify(original, after,
                    tuple.execution(), tuple.input(), tuple.definition()));
        }
    }

    // 【補足】実行レコードの参照（reference）のうち 1 項目（関数呼び出し ID・バッチ ID・位置・順序・セッション・プロンプト）を
    // 変えると拒否されること、さらにツール定義を改変（additionalProperties=true）してダイジェストを辻褄合わせしても
    // 宣言済み定義と一致しないため拒否されることを検証する。
    @Test
    void refusesChangedPartFunctionOrdinalOwnerAndDefinitionWithMatchingMetadata() throws Exception {
        var prefix = prefix(capturedParts());
        var tuple = tuple(prefix, 0);
        for (String field : new String[] {"functionCallId", "batchId", "partIndex", "ordinal", "sessionId", "promptId"}) {
            Map<String, Object> ref = new HashMap<>(tuple.execution().getReference());
            ref.put(field, field.equals("partIndex") || field.equals("ordinal") ? 7 : UUID.randomUUID().toString());
            rejects(prefix, copy(tuple.execution(), ref), tuple.input(), tuple.definition());
        }
        ObjectNode definition = (ObjectNode) JSON.readTree(tuple.definition());
        ((ObjectNode) definition.path("parametersJsonSchema")).put("additionalProperties", true);
        byte[] changed = JSON.writeValueAsBytes(definition);
        Map<String, Object> ref = new HashMap<>(tuple.execution().getReference());
        ref.put("toolDefinitionRef", ref("managed-tool-definition", changed));
        rejects(prefix, copy(tuple.execution(), ref), tuple.input(), changed);
    }

    // 【補足】argsDigest は「payloadJson 文字列の生バイト列」の SHA-256 でなければならないことを検証する:
    // 1. payloadJson の先頭に空白を足し、argsDigest を古いまま → 拒否。
    // 2. 空白込みの生バイト列でダイジェストを再計算 → 受理（JSON を再シリアライズして比べてはいない）。
    // 3. ラッパー全体（入力バイト列）のダイジェストを入れる → 拒否。
    @Test
    void requiresRawPayloadDigestRatherThanReserializedJsonOrWrapperDigest() throws Exception {
        var prefix = prefix(capturedParts());
        var tuple = tuple(prefix, 0);
        ObjectNode wrapper = (ObjectNode) JSON.readTree(tuple.input());
        String payload = wrapper.path("payloadJson").textValue();
        wrapper.put("payloadJson", " \n" + payload);
        byte[] changed = JSON.writeValueAsBytes(wrapper);
        Map<String, Object> ref = new HashMap<>(tuple.execution().getReference());
        ref.put("inputRef", ref("managed-tool-input", changed));
        rejects(prefix, copy(tuple.execution(), ref), changed, tuple.definition());
        String digest = "sha256:" + CsiNativeActivationProof.sha256((" \n" + payload).getBytes(StandardCharsets.UTF_8));
        ref.put("argsDigest", digest);
        ToolExecutionRecord exact = copy(tuple.execution(), ref);
        assertDoesNotThrow(() -> CsiNativeToolReservation.qualify(original, prefix, exact, changed, tuple.definition()));
        ref.put("argsDigest", "sha256:" + CsiNativeActivationProof.sha256(changed));
        rejects(prefix, copy(tuple.execution(), ref), changed, tuple.definition());
    }

    // 【補足】モデルが出した file_path を、Node.js 側（ECMAScript の String.prototype.trim と同じ空白定義: BOM U+FEFF や
    // NBSP U+00A0 を含む）で前後の空白を除き、"./" や "//" を字句的に正規化した結果（dir/marker.txt）と照合することを検証する。
    // 一方、ワークスペース外への移動（../）、絶対パス、ドライブ指定風（C:）、バックスラッシュ、余分な引数は拒否される。
    @Test
    void normalizesOriginalEcmascriptWhitespaceAndLexicalPathButRejectsTraversalAndExtraArgs() throws Exception {
        JsonNode parts = capturedParts();
        ((ObjectNode) parts.get(2).path("functionCall").path("args")).put("file_path", "\ufeff ./dir//marker.txt \u00a0");
        var prefix = prefix(parts);
        var tuple = tuple(prefix, 0);
        ObjectNode wrapper = (ObjectNode) JSON.readTree(tuple.input());
        ObjectNode payload = (ObjectNode) JSON.readTree(wrapper.path("payloadJson").textValue());
        ((ObjectNode) payload.path("input")).put("file_path", "dir/marker.txt");
        wrapper.put("payloadJson", JSON.writeValueAsString(payload));
        byte[] bytes = JSON.writeValueAsBytes(wrapper);
        Map<String, Object> ref = new HashMap<>(tuple.execution().getReference());
        ref.put("inputRef", ref("managed-tool-input", bytes));
        ref.put("argsDigest", "sha256:" + CsiNativeActivationProof.sha256(wrapper.path("payloadJson").textValue().getBytes(StandardCharsets.UTF_8)));
        ToolExecutionRecord normalized = copy(tuple.execution(), ref);
        assertDoesNotThrow(() -> CsiNativeToolReservation.qualify(original, prefix, normalized, bytes, tuple.definition()));
        for (String path : new String[] {"../outside", "/outside", "./C:outside", "dir\\file"}) {
            ((ObjectNode) prefix.pendingBatch().calls().getFirst().args()).put("file_path", path);
            rejects(prefix, normalized, bytes, tuple.definition());
        }
        ((ObjectNode) prefix.pendingBatch().calls().getFirst().args()).put("file_path", "dir/marker.txt").put("foreign", true);
        rejects(prefix, normalized, bytes, tuple.definition());
    }

    // 【補足】保留バッチがない Prefix、入力バイト列の 1 バイト改ざん（参照のダイジェストと不一致）、
    // 2 つの JSON 値の連結や重複キーを持つ入力を、いずれも拒否することを検証する。
    @Test
    void refusesMissingPendingBatchDuplicateJsonTrailingBytesAndInlineHashMismatch() throws Exception {
        var prefix = prefix(capturedParts());
        var tuple = tuple(prefix, 0);
        rejects(CsiNativeActivationProof.Prefix.empty(), tuple.execution(), tuple.input(), tuple.definition());
        byte[] changed = tuple.input().clone();
        changed[0] = (byte) 0xff;
        rejects(prefix, tuple.execution(), changed, tuple.definition());
        for (String text : new String[] {"{} {}", "{\"input\":{},\"input\":{}}"}) {
            byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
            Map<String, Object> ref = new HashMap<>(tuple.execution().getReference());
            ref.put("inputRef", ref("managed-tool-input", bytes));
            rejects(prefix, copy(tuple.execution(), ref), bytes, tuple.definition());
        }
    }

    // 【補足】過去のバッチ（first）と現在のバッチ（next、別プロンプト・別バッチ ID）を合成した Prefix で:
    // - 過去の実行レコードは qualifyRelated（自分の batchId に対応する元バッチで検証）なら通る。
    // - 現在のレコードは qualify（保留中バッチで検証）で通る。過去レコードを qualify に渡すと拒否。
    // - 過去レコードの promptId を現在のものに替える、batchId を未知の値にする → qualifyRelated でも拒否。
    // 同じ関数呼び出し ID が別バッチで再登場しても、所属するアシスタント応答・プロンプトで区別できることの確認。
    @Test
    void qualifiesHistoricalRowsAgainstTheirOwnAssistantAndPrompt() throws Exception {
        var first = prefix(capturedParts());
        var prior = tuple(first, 0);
        var next = prefix(capturedParts(), UUID.randomUUID().toString(), UUID.randomUUID().toString());
        var batches = new HashMap<>(first.batches());
        batches.putAll(next.batches());
        var combined = new CsiNativeActivationProof.Prefix(next.input(), next.checkpoint(), next.lastMessageId(),
                next.attempt(), next.assistantCommitted(), next.stream(), next.usedIds(), next.pendingBatch(), batches, next.fileHistory(), Map.of(), Map.of(), next.nextDeltaOrdinal());
        var current = tuple(combined, 0);
        assertEquals(prior.execution().getReference().get("functionCallId"), current.execution().getReference().get("functionCallId"));
        assertDoesNotThrow(() -> CsiNativeToolReservation.qualifyRelated(original, combined,
                prior.execution(), prior.input(), prior.definition()));
        assertDoesNotThrow(() -> CsiNativeToolReservation.qualify(original, combined,
                current.execution(), current.input(), current.definition()));
        rejects(combined, prior.execution(), prior.input(), prior.definition());
        Map<String, Object> changed = new HashMap<>(prior.execution().getReference());
        changed.put("promptId", next.input().inputId());
        assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.qualifyRelated(original, combined,
                copy(prior.execution(), changed), prior.input(), prior.definition()));
        changed.put("batchId", UUID.randomUUID().toString());
        assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.qualifyRelated(original, combined,
                copy(prior.execution(), changed), prior.input(), prior.definition()));
    }

    // 【補足】同じバッチ ID でも関数呼び出し ID が異なる別のアシスタント応答では、保存済み実行レコードを検証に通せないことを確認する。
    @Test
    void unrelatedNativeAssistantCannotQualifyAStoredFunctionOrPart() throws Exception {
        var first = prefix(capturedParts());
        var tuple = tuple(first, 0);
        JsonNode changedParts = capturedParts();
        ((ObjectNode) changedParts.get(2).path("functionCall")).put("id", "another-native-function");
        var changed = prefix(changedParts);
        assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.qualifyRelated(original, changed,
                tuple.execution(), tuple.input(), tuple.definition()));
    }

    // 【補足】DB を使った read() の検証:
    // 1. 過去バッチの 1 件を予約し、状態を UNKNOWN（結果不明）にする。現在バッチの 3 件も予約する。
    // 2. complete() は過去分も含む 4 件すべてを検証して返し、read() は現在バッチの 3 件だけを ordinal 順に返す。
    // 3. 過去行の runtime_session_id を別セッションに書き換えると、現在分の読み出しであっても read() は拒否する
    //    （過去行も含めて整合性を確認してから返している）。
    @Test
    void currentReadChecksHistoricalUnknownRowsBeforeReturningOnlyCurrentMembers() throws Exception {
        try (Connection connection = connection()) {
            var first = prefix(capturedParts());
            var prior = tuple(first, 0);
            prepare(connection, first, prior);
            try (var statement = connection.createStatement()) {
                statement.executeUpdate("UPDATE ma_tool_execution SET execution_state = 'UNKNOWN'");
            }
            var next = prefix(capturedParts(), UUID.randomUUID().toString(), UUID.randomUUID().toString());
            var batches = new HashMap<>(first.batches());
            batches.putAll(next.batches());
            var combined = new CsiNativeActivationProof.Prefix(next.input(), null, next.lastMessageId(), null,
                    false, null, Set.of(), next.pendingBatch(), batches, next.fileHistory(), Map.of(), Map.of(), next.nextDeltaOrdinal());
            for (int index = 0; index < 3; index++) {
                prepare(connection, combined, tuple(combined, index));
            }
            var inventory = CsiNativeToolReservation.inventory(connection, original);
            assertEquals(4, CsiNativeToolReservation.complete(connection, original, combined, inventory).size());
            var result = CsiNativeToolReservation.read(connection, original, combined, inventory,
                    combined.input().inputId(), combined.pendingBatch().messageId());
            var members = (List<?>) result.get("members");
            assertEquals(3, members.size());
            for (int index = 0; index < members.size(); index++) {
                var member = (Map<?, ?>) members.get(index);
                var ref = (Map<?, ?>) member.get("reference");
                assertEquals(combined.pendingBatch().messageId(), ref.get("batchId"));
                assertEquals(index, ((Number) ref.get("ordinal")).intValue());
            }
            try (var statement = connection.prepareStatement(
                            "UPDATE ma_tool_execution SET runtime_session_id = ?,"
                                    + " runtime_session_key = ? WHERE execution_call_id = ?")) {
                statement.setString(1, "foreign-session");
                statement.setString(2, JdbcRepositorySupport.valueKey("foreign-session"));
                statement.setString(3, prior.execution().getExecutionCallId());
                statement.executeUpdate();
            }
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.read(connection, original, combined,
                    inventory, combined.input().inputId(), combined.pendingBatch().messageId()));
        }
    }

    // 【補足】ページング境界の検証。DB 読み出しは 100 件ずつのページ（LIMIT 100 + カーソル）で行うため、
    // 101 件の呼び出しを予約して、リソース 202 件（実行ごとに入力と定義の 2 件）・メンバー 101 件が
    // 取りこぼしなく読めることを確認する。
    @Test
    void completeReadCrossesStableExecutionPagesWithoutDroppingMembers() throws Exception {
        var parts = JSON.createArrayNode();
        JsonNode originalRead = capturedParts().get(2);
        for (int index = 0; index < 101; index++) {
            ObjectNode part = originalRead.deepCopy();
            ((ObjectNode) part.path("functionCall")).put("id", "page-function-" + index);
            parts.add(part);
        }
        var prefix = prefix(parts);
        try (Connection connection = connection()) {
            for (int index = 0; index < 101; index++) {
                prepare(connection, prefix, tuple(prefix, index));
            }
            var inventory = CsiNativeToolReservation.inventory(connection, original);
            assertEquals(202, inventory.size());
            var result = CsiNativeToolReservation.read(connection, original, prefix, inventory, PROMPT, BATCH);
            assertEquals(101, ((List<?>) result.get("members")).size());
        }
    }

    // 【補足】ファイル履歴の事前検証（preflightHistory）は、凍結バッチにすべての元の実行（read_file を含む 3 件）が
    // 揃っているときだけリソースを昇格することを検証する:
    // - read を除いた 2 件だけの凍結バッチ → 拒否し、6 件のリソースは PUBLISHED のまま（途中まで昇格しない）。
    // - 3 件揃った凍結バッチ → 全リソースが REFERENCED になり、PUBLISHED は 0 件。
    @Test
    void historyPreflightRequiresEveryOriginalRowIncludingReadBeforePromoting() throws Exception {
        var prefix = prefix(capturedParts());
        var tuples = new ArrayList<Tuple>();
        try (Connection connection = connection()) {
            originalSession(connection);
            for (int index = 0; index < 3; index++) {
                var tuple = tuple(prefix, index);
                tuples.add(tuple);
                prepare(connection, prefix, tuple);
            }
            var inventory = CsiNativeToolReservation.inventory(connection, original);
            var omittedRead = frozen(prefix, tuples.subList(1, 3));
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.preflightHistory(
                    connection, original, prefix, omittedRead, inventory));
            assertEquals(6, published(connection));
            CsiNativeToolReservation.preflightHistory(connection, original, prefix, frozen(prefix, tuples), inventory);
            assertEquals(0, published(connection));
            try (var statement = connection.createStatement();
                    var rows = statement.executeQuery(
                                    "SELECT resource_id, publish_command_id, state FROM"
                                            + " ma_resource")) {
                while (rows.next()) {
                    assertEquals(rows.getString("resource_id"), rows.getString("publish_command_id"));
                    assertEquals("REFERENCED", rows.getString("state"));
                }
            }
        }
    }

    // 【補足】REFERENCED に昇格したリソースは、ジャーナル（ma_session_journal_tx）の 1 つのトランザクションと
    // リソース参照（ma_resource_ref）で一意に関連付いていなければならないことを検証する。手順:
    // 1. 関連付けがない状態では complete() は拒否。
    // 2. journal_revision 99 のトランザクションと参照を INSERT → complete() は 3 件を返す。
    //    同じ実行の再 prepare（リトライ）は同じ ID を返すが、新しい呼び出しの追加予約は拒否。
    // 3. 参照の revision を 100 にずらす → 拒否。99 に戻しても、revision 100 のトランザクションが追加で存在すると拒否（一意でない）。
    // 4. 余分なトランザクションを消しても、実行レコード自体を消すと拒否（関連付いたメンバーは消えてはならない）。
    @Test
    void referencedMembersNeedTheUniqueOriginalIntentAssociationAndCannotDisappear() throws Exception {
        var prefix = prefix(capturedParts());
        var tuples = new ArrayList<Tuple>();
        try (Connection connection = connection()) {
            originalSession(connection);
            for (int index = 0; index < 3; index++) {
                var tuple = tuple(prefix, index);
                tuples.add(tuple);
                prepare(connection, prefix, tuple);
            }
            var frozen = frozen(prefix, tuples);
            CsiNativeToolReservation.preflightHistory(connection, original, prefix, frozen,
                    CsiNativeToolReservation.inventory(connection, original));
            associationTables(connection);
            var inventory = CsiNativeToolReservation.inventory(connection, original);
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.complete(connection, original, frozen, inventory));
            try (var statement = connection.createStatement()) {
                statement.executeUpdate(
                        "INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision, command_key_hash, transaction_id, operation, command_id, content_digest, first_sequence, last_sequence, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch, record_encoding, record_bytes, byte_length, record_digest, gmt_create) VALUES ('tenant','workspace','"
                                + SESSION
                                + "',99,'0000000000000000000000000000000000000000000000000000000000000099','fixture-99','commitFileHistory','fixture-99','0000000000000000000000000000000000000000000000000000000000000000',15,15,1,1,'fixture-owner','0000000000000000000000000000000000000000000000000000000000000000',1,'identity',X'7b7d',2,'0000000000000000000000000000000000000000000000000000000000000000'," + ManagedSchemaTime.SQL_NOW + ")");
                statement.executeUpdate(
                        "INSERT INTO ma_resource_ref (session_scope_key, owner_kind, owner_key, owner_revision, resource_key, tenant_id, workspace_id, session_id, resource_id, journal_revision, gmt_create) SELECT session_scope_key, 'JOURNAL', session_scope_key, 99, resource_key, tenant_id, workspace_id, session_id, resource_id, 99, " + ManagedSchemaTime.SQL_NOW + " FROM ma_resource");
            }
            assertEquals(3, CsiNativeToolReservation.complete(connection, original, frozen, inventory).size());
            var retry = tuples.getFirst();
            assertEquals(retry.execution().getExecutionCallId(), CsiNativeToolReservation.prepare(connection, original, frozen,
                    inventory, retry.execution(), retry.input(), retry.definition()).getExecutionCallId());
            assertThrows(RuntimeException.class, () -> prepare(connection, frozen, tuple(frozen, 0)));
            try (var statement = connection.createStatement()) {
                statement.executeUpdate("UPDATE ma_resource_ref SET journal_revision = 100");
            }
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.complete(connection, original, frozen, inventory));
            try (var statement = connection.createStatement()) {
                statement.executeUpdate("UPDATE ma_resource_ref SET journal_revision = 99");
                statement.executeUpdate(
                        "INSERT INTO ma_session_journal_tx (tenant_id, workspace_id, session_id, journal_revision, command_key_hash, transaction_id, operation, command_id, content_digest, first_sequence, last_sequence, event_count, writer_generation, writer_id, writer_token_hash, activation_epoch, record_encoding, record_bytes, byte_length, record_digest, gmt_create) VALUES ('tenant','workspace','"
                                + SESSION
                                + "',100,'0000000000000000000000000000000000000000000000000000000000000100','fixture-100','commitFileHistory','fixture-100','0000000000000000000000000000000000000000000000000000000000000000',15,15,1,1,'fixture-owner','0000000000000000000000000000000000000000000000000000000000000000',1,'identity',X'7b7d',2,'0000000000000000000000000000000000000000000000000000000000000000'," + ManagedSchemaTime.SQL_NOW + ")");
            }
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.complete(connection, original, frozen, inventory));
            try (var statement = connection.createStatement()) {
                statement.executeUpdate(
                        "DELETE FROM ma_session_journal_tx WHERE journal_revision = 100");
                statement.executeUpdate("DELETE FROM ma_tool_execution");
            }
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.complete(connection, original, frozen, inventory));
        }
    }

    // 【補足】まだジャーナルにコミットされていない「候補」トランザクション（シーケンス 15、revision 99）として
    // complete() に位置を明示的に渡す場合の検証。参照行だけがあってトランザクション行がない状態では、
    // 引数なしの complete() は拒否、(15, 99) を渡すと受理、それ以外の組 (16,99)(15,100)(0,99)(15,0)(-1,99) は拒否。
    // 検証中にジャーナル行を作っていないこと、参照の workspace_id を改ざんすると拒否されることも確認する。
    @Test
    void candidateHistoryMembersNeedTheirExactSameTransactionResourceAssociation() throws Exception {
        var prefix = prefix(capturedParts());
        var tuples = new ArrayList<Tuple>();
        try (Connection connection = connection()) {
            originalSession(connection);
            for (int index = 0; index < 3; index++) {
                var tuple = tuple(prefix, index);
                tuples.add(tuple);
                prepare(connection, prefix, tuple);
            }
            var frozen = frozen(prefix, tuples);
            CsiNativeToolReservation.preflightHistory(connection, original, prefix, frozen,
                    CsiNativeToolReservation.inventory(connection, original));
            associationTables(connection);
            try (var statement = connection.createStatement()) {
                statement.executeUpdate(
                        "INSERT INTO ma_resource_ref (session_scope_key, owner_kind, owner_key, owner_revision, resource_key, tenant_id, workspace_id, session_id, resource_id, journal_revision, gmt_create) SELECT session_scope_key, 'JOURNAL', session_scope_key, 99, resource_key, tenant_id, workspace_id, session_id, resource_id, 99, " + ManagedSchemaTime.SQL_NOW + " FROM ma_resource");
            }
            var inventory = CsiNativeToolReservation.inventory(connection, original);
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.complete(connection, original, frozen, inventory));
            assertEquals(3, CsiNativeToolReservation.complete(connection, original, frozen, inventory, 15, 99).size());
            for (long[] candidate : new long[][] {{16, 99}, {15, 100}, {0, 99}, {15, 0}, {-1, 99}}) {
                assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.complete(connection, original,
                        frozen, inventory, candidate[0], candidate[1]));
            }
            try (var statement = connection.createStatement();
                    var row = statement.executeQuery("SELECT COUNT(*) FROM ma_session_journal_tx")) {
                row.next();
                assertEquals(0, row.getInt(1));
            }
            try (var statement = connection.createStatement()) {
                statement.executeUpdate("UPDATE ma_resource_ref SET workspace_id = 'foreign'");
            }
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.complete(connection, original,
                    frozen, inventory, 15, 99));
        }
    }

    // 【補足】読み取り専用バッチ（2 件とも read_file に書き換え）で toolIntent（実行意図）を 1 件確定する場合の検証:
    // 1. preflightNative は intent に入った 1 件分のリソース（入力・定義の 2 件）だけを REFERENCED にし、残り 2 件は PUBLISHED のまま。
    // 2. 関連付け（ma_resource_ref）を REFERENCED 分だけ作ると complete() は 2 件を返す。
    // 3. 既存実行の再 prepare は同じ ID を返すが、後から 3 件目を割り当てる（late allocation）のは拒否。
    // 4. checkpoint 時の qualifyNativeBatch(checkpoint=true) は、全メンバーに intent がないため拒否。
    // 5. 参照の revision をずらすと complete() は拒否。
    @Test
    void readonlyIntentPromotesOnlyEnteredResourcesAndKeepsExactRetryWithoutLateAllocation() throws Exception {
        var parts = capturedParts();
        ((ObjectNode) parts.get(3).path("functionCall")).put("name", "read_file")
                .set("args", parts.get(2).path("functionCall").path("args"));
        var prefix = prefix(parts);
        var first = tuple(prefix, 0);
        var second = tuple(prefix, 1);
        try (Connection connection = connection()) {
            originalSession(connection);
            prepare(connection, prefix, first);
            prepare(connection, prefix, second);
            var entered = entered(prefix, first, 99, 20);
            CsiNativeToolReservation.preflightNative(connection, original, prefix, entered,
                    CsiNativeToolReservation.inventory(connection, original), "toolIntent");
            assertEquals(2, published(connection));
            associationTables(connection);
            var inventory = CsiNativeToolReservation.inventory(connection, original);
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.complete(connection, original, entered, inventory));
            try (var statement = connection.createStatement()) {
                statement.executeUpdate(
                        "INSERT INTO ma_resource_ref (session_scope_key, owner_kind, owner_key, owner_revision, resource_key, tenant_id, workspace_id, session_id, resource_id, journal_revision, gmt_create) SELECT session_scope_key, 'JOURNAL', session_scope_key, 99, resource_key, tenant_id, workspace_id, session_id, resource_id, 99, " + ManagedSchemaTime.SQL_NOW + " FROM ma_resource WHERE state = 'REFERENCED'");
            }
            assertEquals(2, CsiNativeToolReservation.complete(connection, original, entered, inventory).size());
            assertEquals(first.execution().getExecutionCallId(), CsiNativeToolReservation.prepare(connection, original,
                    entered, inventory, first.execution(), first.input(), first.definition()).getExecutionCallId());
            assertThrows(RuntimeException.class, () -> prepare(connection, entered, tuple(entered, 2)));
            var all = CsiNativeToolReservation.complete(connection, original, entered, inventory);
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.qualifyNativeBatch(entered, all, true));
            try (var statement = connection.createStatement()) {
                statement.executeUpdate("UPDATE ma_resource_ref SET journal_revision = 100");
            }
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.complete(connection, original, entered, inventory));
        }
    }

    // 【補足】preflightNative が昇格前に拒否するケースの検証（拒否時は 1 件も昇格しない）:
    // - 2 件の呼び出しが同じ入力/定義リソースと argsDigest を共有している → 拒否、PUBLISHED は 2 件のまま。
    // - read と write（変更系）が混在するバッチ → 拒否、PUBLISHED は 4 件のまま。
    @Test
    void readonlyFreezeRefusesSharedResourcesOrMixedMutationBeforeAnyPromotion() throws Exception {
        var parts = capturedParts();
        ((ObjectNode) parts.get(3).path("functionCall")).put("name", "read_file")
                .set("args", parts.get(2).path("functionCall").path("args"));
        var prefix = prefix(parts);
        var first = tuple(prefix, 0);
        var second = tuple(prefix, 1);
        Map<String, Object> shared = new HashMap<>(second.execution().getReference());
        for (String field : List.of("inputRef", "toolDefinitionRef", "argsDigest")) {
            shared.put(field, first.execution().getReference().get(field));
        }
        var reused = new Tuple(copy(second.execution(), shared), first.input(), first.definition());
        try (Connection connection = connection()) {
            originalSession(connection);
            prepare(connection, prefix, first);
            prepare(connection, prefix, reused);
            var entered = entered(prefix, first, 99, 20);
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.preflightNative(connection, original,
                    prefix, entered, CsiNativeToolReservation.inventory(connection, original), "toolIntent"));
            assertEquals(2, published(connection));
        }
        var mixed = prefix(capturedParts());
        var read = tuple(mixed, 0);
        var write = tuple(mixed, 1);
        try (Connection connection = connection()) {
            originalSession(connection);
            prepare(connection, mixed, read);
            prepare(connection, mixed, write);
            var entered = entered(mixed, read, 99, 20);
            assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.preflightNative(connection, original,
                    mixed, entered, CsiNativeToolReservation.inventory(connection, original), "toolIntent"));
            assertEquals(4, published(connection));
        }
    }

    // 【補足】指定した tuple に対する toolIntent（実行意図、ジャーナル revision と sequence 付き）を追加した Prefix を返すヘルパー。
    // requestDigest の先頭 7 文字（"sha256:"）を除いた 16 進部分を intent に記録する。
    private static CsiNativeActivationProof.Prefix entered(CsiNativeActivationProof.Prefix prefix, Tuple tuple,
            long revision, long sequence) {
        JsonNode ref = JSON.valueToTree(tuple.execution().getReference());
        ObjectNode payload = JSON.createObjectNode().put("executionCallId", tuple.execution().getExecutionCallId())
                .put("batchId", ref.path("batchId").textValue()).put("ordinal", ref.path("ordinal").longValue())
                .put("outcomeSource", "runtime");
        payload.set("argsRef", ref.path("inputRef"));
        payload.set("toolDefinitionRef", ref.path("toolDefinitionRef"));
        var intents = new HashMap<>(prefix.intents());
        intents.put(tuple.execution().getExecutionCallId(), new CsiNativeActivationProof.ToolIntent(payload, revision, sequence,
                tuple.execution().getRequestDigest().substring(7)));
        return new CsiNativeActivationProof.Prefix(prefix.input(), prefix.checkpoint(), prefix.lastMessageId(), prefix.attempt(),
                prefix.assistantCommitted(), prefix.stream(), prefix.usedIds(), prefix.pendingBatch(), prefix.batches(),
                prefix.fileHistory(), intents, prefix.receipts(), prefix.nextDeltaOrdinal());
    }

    // 【補足】元の非公開 CSI セッション（READY）を DB に登録する。preflight 系は単一セッションかつ READY を前提にする。
    private void originalSession(Connection connection) throws Exception {
        JdbcRuntimeSessionRepository.insertSession(connection, new RuntimeSessionRecord(
                new RuntimeSession(SESSION, SESSION, "bootstrap", request.getScope()), "binding", 1,
                RuntimeSessionRecord.State.READY, 1, Instant.now()));
    }

    private static int published(Connection connection) throws Exception {
        try (var statement = connection.createStatement();
                var row = statement.executeQuery(
                                "SELECT COUNT(*) FROM ma_resource WHERE state = 'PUBLISHED'")) {
            row.next();
            return row.getInt(1);
        }
    }

    // 【補足】ファイル履歴に「intent 段階の準備（preparation）」と凍結バッチ（FrozenBatch、sequence 15）を持つ Prefix を作る。
    // invocations には各実行の ID・requestDigest と、参照から抜き出した位置・リソース参照を入れる。
    private static CsiNativeActivationProof.Prefix frozen(CsiNativeActivationProof.Prefix prefix, List<Tuple> tuples) {
        var preparation = JSON.createObjectNode().put("stage", "intent").put("promptId", PROMPT).put("batchId", BATCH);
        var invocations = preparation.putArray("invocations");
        for (Tuple tuple : tuples) {
            var reference = JSON.valueToTree(tuple.execution().getReference());
            var invocation = invocations.addObject().put("executionCallId", tuple.execution().getExecutionCallId())
                    .put("requestDigest", tuple.execution().getRequestDigest());
            for (String field : List.of("callId", "functionCallId", "partIndex", "ordinal", "inputRef", "toolDefinitionRef"))
                invocation.set(field, reference.get(field));
        }
        JsonNode ref = JSON.valueToTree(ref("managed-file_history", "{}".getBytes(StandardCharsets.UTF_8)));
        var batch = new CsiNativeActivationProof.FrozenBatch(ref, null,
                new ArrayList<>(JSON.convertValue(invocations, new com.fasterxml.jackson.core.type.TypeReference<List<JsonNode>>() {})), 15, 0);
        return new CsiNativeActivationProof.Prefix(prefix.input(), prefix.checkpoint(), prefix.lastMessageId(), prefix.attempt(),
                prefix.assistantCommitted(), prefix.stream(), prefix.usedIds(), prefix.pendingBatch(), prefix.batches(),
                new CsiNativeActivationProof.FileHistory(ref, JSON.createObjectNode().set("preparation", preparation), Map.of(BATCH, batch)), Map.of(), Map.of(), prefix.nextDeltaOrdinal());
    }

    // 【補足】関連付けを作る前の前提として、リソース参照テーブルが空であることを確認するだけのヘルパー。
    private static void associationTables(Connection connection) throws Exception {
        assertEquals(0, count(connection, "ma_resource_ref"));
    }

    private static int count(Connection connection, String table) throws Exception {
        try (var statement = connection.createStatement();
                var rows = statement.executeQuery("SELECT COUNT(*) FROM " + table)) {
            rows.next();
            return rows.getInt(1);
        }
    }

    private void prepare(Connection connection, CsiNativeActivationProof.Prefix prefix, Tuple tuple) throws Exception {
        CsiNativeToolReservation.prepare(connection, original, prefix,
                CsiNativeToolReservation.inventory(connection, original), tuple.execution(), tuple.input(), tuple.definition());
    }

    // 【補足】テストごとに新しい H2 インメモリ DB を作り、自動コミットを切った接続を返す。
    // DB_CLOSE_DELAY=0 なので、最後の接続を閉じると DB ごと破棄される。
    private static Connection connection() throws Exception {
        var source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:csi-members-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=0;DATABASE_TO_LOWER=TRUE");
        Connection connection = source.getConnection();
        ManagedSchema.initialize(source);
        connection.setAutoCommit(false);
        return connection;
    }

    private static void rejects(CsiNativeActivationProof.Prefix prefix, ToolExecutionRecord execution, byte[] input, byte[] definition) {
        assertThrows(RuntimeException.class, () -> CsiNativeToolReservation.qualify(
                new JdbcCsiFilesRetirementGuard.Original(CsiFilesRetirementProfile.request(new ContextBinding(
                        "tenant", "workspace", 1, "storage", ".", CsiFilesRetirementProfile.CONTEXT_CONFIG_REF, 1), "/workspace", SESSION),
                        "binding", 1, RuntimeBindingRecord.State.READY, false, 1, 2L), prefix, execution, input, definition));
    }

    private static JsonNode capturedParts() throws Exception {
        try (var stream = CsiNativeToolReservationTest.class.getResourceAsStream("/csi-native-function-parts-baseline.json")) {
            return JSON.readTree(stream);
        }
    }

    private static CsiNativeActivationProof.Prefix prefix(JsonNode parts) {
        return prefix(parts, PROMPT, BATCH);
    }

    // 【補足】モデル応答の parts から関数呼び出しだけを抜き出し、保留中バッチ（PendingBatch）として持つ Prefix を作る。
    // FunctionCall の第 4 引数は parts 全体での位置（partIndex）、第 5 引数は呼び出しだけで数えた順序（ordinal）。
    private static CsiNativeActivationProof.Prefix prefix(JsonNode parts, String prompt, String batchId) {
        var calls = new ArrayList<CsiNativeActivationProof.FunctionCall>();
        for (int index = 0; index < parts.size(); index++) {
            JsonNode call = parts.get(index).path("functionCall");
            if (!call.isMissingNode()) {
                calls.add(new CsiNativeActivationProof.FunctionCall(call.path("id").textValue(), call.path("name").textValue(),
                        call.path("args").deepCopy(), index, calls.size()));
            }
        }
        var batch = new CsiNativeActivationProof.PendingBatch(batchId, JSON.createObjectNode(), calls);
        return new CsiNativeActivationProof.Prefix(new CsiNativeActivationProof.Input(prompt, "unit", "user", true),
                null, batchId, null, false, null, Set.of(), batch,
                Map.of(batchId, new CsiNativeActivationProof.OriginalBatch(prompt, batch)), null, Map.of(), Map.of(), 0);
    }

    // 【補足】ordinal 番目の呼び出しから、本番と同じ形の tuple を組み立てる:
    // 1. payloadJson = {toolName, input} を JSON 文字列化し、ラッパー {harnessSessionId, runtimeSessionId, payloadJson} を入力バイト列にする。
    // 2. csi-native-file-declarations.json から同名ツールの宣言をツール定義バイト列にする。
    // 3. 参照（reference）にセッション/プロンプト/バッチ/位置/argsDigest/リソース参照を入れ、PREPARED 状態の実行レコードを作る。
    private static Tuple tuple(CsiNativeActivationProof.Prefix prefix, int ordinal) throws Exception {
        var call = prefix.pendingBatch().calls().get(ordinal);
        String payload = JSON.writeValueAsString(Map.of("toolName", call.name(), "input", call.args()));
        byte[] input = JSON.writeValueAsBytes(Map.of("harnessSessionId", SESSION, "runtimeSessionId", SESSION, "payloadJson", payload));
        byte[] definition;
        try (var stream = CsiNativeToolReservationTest.class.getResourceAsStream("/csi-native-file-declarations.json")) {
            JsonNode declared = null;
            for (JsonNode candidate : JSON.readTree(stream)) {
                if (call.name().equals(candidate.path("name").textValue())) {
                    declared = candidate;
                }
            }
            definition = JSON.writeValueAsBytes(declared);
        }
        String id = UUID.randomUUID().toString();
        Map<String, Object> reference = new HashMap<>(Map.of("sessionId", SESSION, "promptId", prefix.input().inputId(),
                "callId", id, "argsDigest", "sha256:" + CsiNativeActivationProof.sha256(payload.getBytes(StandardCharsets.UTF_8)),
                "batchId", prefix.pendingBatch().messageId(), "functionCallId", call.id(), "ordinal", ordinal, "partIndex", call.partIndex(),
                "inputRef", ref("managed-tool-input", input), "toolDefinitionRef", ref("managed-tool-definition", definition)));
        reference.put("dispatchMode", "deferred");
        return new Tuple(ToolExecutionRecord.prepared("unit-execution-" + id, SESSION + ":" + id, "binding", 1,
                SESSION, SESSION, prefix.input().inputId(), id, (String) reference.get("argsDigest"), reference), input, definition);
    }

    private static Map<String, Object> ref(String kind, byte[] bytes) {
        return Map.of("resourceId", UUID.randomUUID().toString(), "kind", kind, "schemaVersion", 1,
                "byteLength", bytes.length, "digest", CsiNativeActivationProof.sha256(bytes));
    }

    // 【補足】実行 ID・冪等キーは元のまま、参照（ref）だけを差し替えた実行レコードを作る（改ざんケースの生成用）。
    private static ToolExecutionRecord copy(ToolExecutionRecord original, Map<String, Object> ref) {
        return ToolExecutionRecord.prepared(original.getExecutionCallId(), original.getIdempotencyKey(), original.getBindingId(), 1,
                SESSION, (String) ref.get("sessionId"), (String) ref.get("promptId"), (String) ref.get("callId"),
                (String) ref.get("argsDigest"), ref);
    }

    private record Tuple(ToolExecutionRecord execution, byte[] input, byte[] definition) {
    }
}
