package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: Managed Session ストア API（Hosted Harness＝TypeScript 側がサーバー＝Java 側へ Session の
// 状態を書き込む内部 HTTP API）の契約を、共有フィクスチャ
// packages/core/src/managed-runtime/contracts/managed-session-store-v1.fixtures.json と突き合わせる契約テスト。
// - ヘッダー名・各種上限値・イベント種別・エラー分類（HTTP ステータス＋エラーコード）・genesis トランザクションのバイト列が、
//   Java 側の定数（ManagedSessionStoreModels など）と完全一致することを確認する。
// - どちらかの言語だけ値を変えると、本番で Harness の書き込みがサーバーに拒否されるため、このテストで早期に検出する。

import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedExtensionRecords;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ManagedSessionStoreContractFixtureTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    // 【補足】クラス読み込み時に共有フィクスチャの場所を一度だけ探しておく（static フィールドの初期化）。
    private static final Path FIXTURE = findFixture();

    // 【補足】契約バージョンが 1 であること、ヘッダー（テナント ID と Writer トークン）と上限値の「キー集合」が期待どおりで、
    // 各値が Java 側の定数と一致することを確認する。キー集合も比較するので、フィクスチャに新しいキーが追加されたのに
    // Java 側が対応していない場合も検出できる。
    @Test
    void consumesSharedHeadersAndLimits() throws IOException {
        JsonNode contract = read();
        JsonNode headers = contract.required("headers");
        JsonNode limits = contract.required("limits");

        assertEquals(1, contract.required("contractVersion").intValue());
        // Every header and limit is read: a key nobody asserts cannot hide.
        // すべてのヘッダーと上限値を読み取り、どのキーもアサーションから漏れないようにする。
        assertEquals(Set.of("tenant", "writerToken"),
                fieldNames(headers).keySet());
        assertEquals(Set.of("maxInlineResourceBytes",
                "maxResourcesPerTransaction", "maxTransactionBytes",
                "maxTransactionEvents", "maxJsonDepth", "maxEventBytes",
                "maxCommitMarkerBytes",
                "minimumWriterTokenLength", "maximumWriterTokenLength",
                "minimumLeaseDurationMs", "maximumLeaseDurationMs"),
                fieldNames(limits).keySet());
        assertEquals(TenantContextFilter.HEADER,
                headers.required("tenant").textValue());
        assertEquals(ManagedSessionStoreModels.WRITER_TOKEN_HEADER,
                headers.required("writerToken").textValue());
        assertEquals(ManagedSessionStoreModels.MAX_INLINE_RESOURCE_BYTES,
                limits.required("maxInlineResourceBytes").intValue());
        assertEquals(ManagedSessionStoreModels.MAX_RESOURCES_PER_TRANSACTION,
                limits.required("maxResourcesPerTransaction").intValue());
        assertEquals(ManagedSessionStoreModels.MAX_TRANSACTION_BYTES,
                limits.required("maxTransactionBytes").intValue());
        assertEquals(ManagedSessionStoreModels.MAX_TRANSACTION_EVENTS,
                limits.required("maxTransactionEvents").intValue());
        assertEquals(ManagedSessionStoreModels.MAX_JSON_DEPTH,
                limits.required("maxJsonDepth").intValue());
        assertEquals(ManagedSessionStoreModels.MAX_EVENT_BYTES,
                limits.required("maxEventBytes").intValue());
        assertEquals(ManagedSessionStoreModels.MAX_COMMIT_MARKER_BYTES,
                limits.required("maxCommitMarkerBytes").intValue());
        assertEquals(ManagedSessionStoreModels.MIN_WRITER_TOKEN_LENGTH,
                limits.required("minimumWriterTokenLength").intValue());
        assertEquals(ManagedSessionStoreModels.MAX_WRITER_TOKEN_LENGTH,
                limits.required("maximumWriterTokenLength").intValue());
        assertEquals(ManagedSessionStoreModels.MIN_LEASE_MILLIS,
                limits.required("minimumLeaseDurationMs").longValue());
        assertEquals(ManagedSessionStoreModels.MAX_LEASE_MILLIS,
                limits.required("maximumLeaseDurationMs").longValue());
        assertEquals(JSON.valueToTree(ManagedExtensionRecords.EVENT_KINDS),
                contract.required("eventKinds"));
    }

    // 【補足】バイト列の完全一致を確認する:
    // 1. 各リソースの UTF-8 文字列から、Base64・バイト長・SHA-256 ダイジェストを Java で再計算してフィクスチャと一致させる。
    // 2. genesis（Session 作成時の最初の）トランザクション: 要約（レコード数 2、イベント 0、operation=session.create、
    //    各種ダイジェストは無し）がレコード本体と矛盾しないこと。
    // 3. レコードを Jackson で 1 行ずつ JSON 化して改行で連結した JSON Lines が、フィクスチャのバイト列・長さ・ダイジェストと
    //    一致すること（＝TS 側と Java 側で JSON のシリアライズ結果がバイト単位で同じ）。
    @Test
    void reconstructsSharedExactBytesAndDigests() throws IOException {
        JsonNode contract = read();
        for (JsonNode resource : contract.required("resources")) {
            byte[] bytes = resource.required("utf8").textValue()
                    .getBytes(StandardCharsets.UTF_8);
            assertEquals(resource.required("bytesBase64").textValue(),
                    Base64.getEncoder().encodeToString(bytes));
            assertEquals(resource.required("byteLength").longValue(),
                    bytes.length);
            assertEquals(resource.required("digest").textValue(),
                    sha256(bytes));
        }

        JsonNode transaction = contract.required("genesisTransaction");
        JsonNode request = transaction.required("expectedRequest");
        // Internal coherence of the published shape, not only of the digest:
        // an edit regenerating one field must not keep the fixture green
        // while its request summary disagrees with its records.
        // 公開形式はダイジェストに加えて内部の整合性も確認する。1 フィールドを再生成した結果、要求の要約
        // とレコードが食い違ってもフィクスチャが通ってはならない。
        assertEquals(request.required("recordCount").intValue(),
                transaction.required("records").size());
        String sessionId = contract.required("sessionKey")
                .required("sessionId").textValue();
        for (JsonNode record : transaction.required("records")) {
            assertEquals(sessionId, record.required("sessionId").textValue());
        }
        long firstSequence = request.required("firstSequence").longValue();
        long lastSequence = request.required("lastSequence").longValue();
        long eventCount = request.required("eventCount").longValue();
        assertEquals("session.create",
                request.required("operation").textValue());
        assertEquals(0L, eventCount);
        assertEquals(0L, firstSequence);
        assertEquals(0L, lastSequence);
        assertEquals(2, request.required("recordCount").intValue());
        assertTrue(request.path("eventsDigest").isMissingNode()
                || request.required("eventsDigest").isNull());
        assertTrue(request.path("previousCommitDigest").isMissingNode()
                || request.required("previousCommitDigest").isNull());
        assertTrue(request.path("commitDigest").isMissingNode()
                || request.required("commitDigest").isNull());
        StringBuilder jsonl = new StringBuilder();
        for (JsonNode record : transaction.required("records")) {
            jsonl.append(JSON.writeValueAsString(record)).append('\n');
        }
        byte[] bytes = jsonl.toString().getBytes(StandardCharsets.UTF_8);
        assertEquals(transaction.required("jsonl").textValue(),
                jsonl.toString());
        assertEquals(transaction.required("recordBytesBase64").textValue(),
                Base64.getEncoder().encodeToString(bytes));
        assertEquals(transaction.required("byteLength").longValue(),
                bytes.length);
        assertEquals(transaction.required("recordDigest").textValue(),
                sha256(bytes));
        assertEquals(transaction.required("recordDigest").textValue(),
                transaction.required("expectedRequest")
                        .required("contentDigest").textValue());
    }

    // 【補足】エラー分類の対応表（名前 → HTTP ステータス＋エラーコード）を Java 側で組み立て、フィクスチャと完全一致させる。
    // Harness はこのコードを見て再試行するか諦めるかを決めるため、両言語でずれてはならない。
    // LinkedHashMap は挿入順を保つ Map（Java 標準）。
    @Test
    void consumesSharedErrorClassifications() throws IOException {
        Map<String, ExpectedError> expected = new LinkedHashMap<>();
        expected.put("writerConflict", new ExpectedError(
                HttpStatus.CONFLICT.value(),
                ManagedSessionStoreModels.ERROR_WRITER_CONFLICT));
        expected.put("idempotencyConflict", new ExpectedError(
                HttpStatus.CONFLICT.value(),
                ManagedSessionStoreModels.ERROR_IDEMPOTENCY_CONFLICT));
        expected.put("recoveryConflict", new ExpectedError(
                HttpStatus.CONFLICT.value(),
                ManagedSessionStoreModels.ERROR_RECOVERY_CONFLICT));
        expected.put("resourceMissing", new ExpectedError(
                HttpStatus.CONFLICT.value(),
                ManagedSessionStoreModels.ERROR_RESOURCE_MISSING));
        expected.put("resourceNotFound", new ExpectedError(
                HttpStatus.NOT_FOUND.value(),
                ManagedSessionStoreModels.ERROR_RESOURCE_NOT_FOUND));
        expected.put("writerCredentialInvalid", new ExpectedError(
                HttpStatus.FORBIDDEN.value(),
                ManagedSessionStoreModels.ERROR_WRITER_CREDENTIAL_INVALID));
        expected.put("ossDisabled", new ExpectedError(
                HttpStatus.NOT_IMPLEMENTED.value(),
                ManagedSessionStoreModels.ERROR_OSS_DISABLED));
        expected.put("invalidRequest", new ExpectedError(
                HttpStatus.BAD_REQUEST.value(),
                ManagedSessionStoreModels.ERROR_INVALID_REQUEST));
        expected.put("payloadTooLarge", new ExpectedError(
                HttpStatus.PAYLOAD_TOO_LARGE.value(),
                ManagedSessionStoreModels.ERROR_PAYLOAD_TOO_LARGE));
        expected.put("journalCorrupt", new ExpectedError(
                HttpStatus.INTERNAL_SERVER_ERROR.value(),
                ManagedSessionStoreModels.ERROR_JOURNAL_CORRUPT));
        expected.put("headCorrupt", new ExpectedError(
                HttpStatus.INTERNAL_SERVER_ERROR.value(),
                ManagedSessionStoreModels.ERROR_HEAD_CORRUPT));

        JsonNode errors = read().required("errors");
        assertEquals(expected.keySet(), fieldNames(errors).keySet());
        expected.forEach((name, value) -> {
            JsonNode fixture = errors.required(name);
            assertEquals(value.status(),
                    fixture.required("status").intValue(), name);
            assertEquals(value.code(),
                    fixture.required("code").textValue(), name);
        });
    }

    private static JsonNode read() throws IOException {
        assertTrue(Files.isRegularFile(FIXTURE),
                () -> "missing shared contract fixture: " + FIXTURE);
        return JSON.readTree(FIXTURE.toFile());
    }

    // 【補足】JSON オブジェクトのフィールドを順序付き Map に変換する（キー集合の比較用）。
    private static Map<String, JsonNode> fieldNames(JsonNode object) {
        Map<String, JsonNode> fields = new LinkedHashMap<>();
        object.properties().forEach(field -> fields.put(field.getKey(),
                field.getValue()));
        return fields;
    }

    // 【補足】user.dir から最大 6 階層さかのぼって共有フィクスチャを探す。見つからなければ AssertionError。
    private static Path findFixture() {
        Path current = Path.of(System.getProperty("user.dir"))
                .toAbsolutePath();
        for (int depth = 0; depth < 6 && current != null; depth++) {
            Path candidate = current.resolve(Path.of("packages", "core",
                    "src", "managed-runtime", "contracts",
                    "managed-session-store-v1.fixtures.json"));
            if (Files.isRegularFile(candidate)) {
                return candidate;
            }
            current = current.getParent();
        }
        throw new AssertionError(
                "cannot locate shared Managed Session store fixture");
    }

    private static String sha256(byte[] value) {
        try {
            return HexFormat.of().formatHex(MessageDigest
                    .getInstance("SHA-256").digest(value));
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】期待するエラー（HTTP ステータスとエラーコード）の組。record は Java 16+ の不変データクラス。
    private record ExpectedError(int status, String code) {
    }
}
