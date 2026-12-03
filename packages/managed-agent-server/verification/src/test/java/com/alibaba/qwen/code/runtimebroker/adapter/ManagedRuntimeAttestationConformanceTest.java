package com.alibaba.qwen.code.runtimebroker.adapter;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: Broker（Java）と Runtime（TypeScript）の間で共有している「契約ファイル」
// （packages/cli/src/serve/contracts/ にある managed-runtime-attestation-v2 / managed-runtime-tool-v2 の
// *.fixtures.json と *.schema.json）を Java 側から読み、その内容が Java 実装の前提と一致しているかを検証する
// 適合性（conformance）テスト。
// 契約ファイルは TypeScript 側のテストでも使われるため、どちらかの言語だけを変更して契約がずれると、
// このテスト（またはTS 側のテスト）が失敗して気付ける仕組みになっている。
// contractDirectory() は HttpRuntimeTransportTest など他のテストからも契約ファイルの場所を探すのに使われる（public）。
public class ManagedRuntimeAttestationConformanceTest {
    private static final ObjectMapper JSON = new ObjectMapper();    // 【補足】契約ファイルのパス。static 初期化時にリポジトリ内を探索して決める（見つからなければクラス読み込み時に失敗）。

    private static final Path CONTRACT_DIR = findContractDirectory();
    private static final Path FIXTURES = CONTRACT_DIR.resolve(
            "managed-runtime-attestation-v2.fixtures.json");
    private static final Path SCHEMA = CONTRACT_DIR.resolve(
            "managed-runtime-attestation-v2.schema.json");
    private static final Path TOOL_FIXTURES = CONTRACT_DIR.resolve(
            "managed-runtime-tool-v2.fixtures.json");
    private static final Path TOOL_SCHEMA = CONTRACT_DIR.resolve(
            "managed-runtime-tool-v2.schema.json");

    // 【補足】attestation ルートの定義（POST /internal/managed-runtime/v2/attest、プロトコル版 2、要求・応答とも 16KiB 上限、
    // Cache-Control: no-store）が Java 側の想定どおりであること。
    @Test
    void consumesTheSharedRouteAndLimitContract() throws IOException {
        JsonNode suite = read(FIXTURES);
        JsonNode route = suite.required("route");

        assertEquals(1, suite.required("contractVersion").intValue());
        assertEquals("attest", route.required("key").textValue());
        assertEquals("POST", route.required("method").textValue());
        assertEquals("/internal/managed-runtime/v2/attest",
                route.required("path").textValue());
        assertEquals(2, route.required("protocolVersion").intValue());
        assertEquals(16 * 1024, route.required("requestBodyLimitBytes").intValue());
        assertEquals(16 * 1024, route.required("responseBodyLimitBytes").intValue());
        assertEquals("no-store", route.required("cacheControl").textValue());
    }

    // 【補足】attestation の全ケースについて、ID が重複していないこと、期待される分類が Java の
    // HttpRuntimeTransport.classificationFor(状態コード) と一致すること、5 種類の分類がすべて網羅されていることを確認する。
    @Test
    void consumesEverySharedOutcomeClassification() throws IOException {
        JsonNode cases = read(FIXTURES).required("cases");
        Set<String> ids = new HashSet<>();
        Set<String> classifications = new HashSet<>();

        for (JsonNode fixture : cases) {
            String id = fixture.required("id").textValue();
            int status = fixture.required("expected").required("status").intValue();
            String classification = fixture.required("expected")
                    .required("classification").textValue();
            assertTrue(ids.add(id), () -> "duplicate fixture id: " + id);
            assertEquals(classify(status), classification, id);
            classifications.add(classification);
        }

        assertEquals(Set.of("ok", "credentials", "protocol", "identity", "incompatible"),
                classifications);
    }

    // 【補足】attestation の要求・応答のフィールド集合を固定（pin）し、JSON Schema 側でも
    // unevaluatedProperties=false（未定義のプロパティを許さない「閉じた」形）になっていることを確認する。
    @Test
    void pinsClosedRequestAndResponseShapes() throws IOException {
        JsonNode suite = read(FIXTURES);
        JsonNode success = findCase(suite.required("cases"), "success");
        Set<String> requestFields = fieldNames(success.required("request").required("body"));
        Set<String> responseFields = fieldNames(success.required("expected").required("body"));

        assertEquals(Set.of("protocolVersion", "provisionRequestId", "tenantId",
                "workspaceId", "workspaceGeneration", "workspaceCwd",
                "capabilityDigest", "isolationClass"), requestFields);
        assertEquals(Set.of("protocolVersion", "runtimeInstanceId", "runtimeIncarnation",
                "leaseId", "epoch", "provisionRequestId", "tenantId", "workspaceId",
                "workspaceGeneration", "workspaceCwd", "capabilityDigest",
                "isolationClass"), responseFields);

        JsonNode definitions = read(SCHEMA).required("$defs");
        assertFalse(definitions.required("requestBody")
                .required("unevaluatedProperties").booleanValue());
        assertFalse(definitions.required("responseBody")
                .required("unevaluatedProperties").booleanValue());
    }

    // 【補足】ツール v2 の 4 ルート（execute / status / cancel / acknowledge）の定義: パス、プロトコル版、
    // 要求上限（execute だけ 256KiB、他は 16KiB）、応答上限 1MiB、no-store。identity は token / leaseId / epoch の 3 つ。
    @Test
    void consumesTheSharedToolRouteContract() throws IOException {
        JsonNode suite = read(TOOL_FIXTURES);
        assertEquals(1, suite.required("contractVersion").intValue());
        JsonNode routes = suite.required("routes");
        assertEquals(4, routes.size());
        Set<String> keys = new HashSet<>();
        for (JsonNode route : routes) {
            String key = route.required("key").textValue();
            assertTrue(keys.add(key));
            assertEquals("POST", route.required("method").textValue());
            assertEquals("/internal/managed-runtime/v2/" + key,
                    route.required("path").textValue());
            assertEquals(2, route.required("protocolVersion").intValue());
            assertEquals("execute".equals(key) ? 256 * 1024 : 16 * 1024,
                    route.required("requestBodyLimitBytes").intValue());
            assertEquals(1024 * 1024,
                    route.required("responseBodyLimitBytes").intValue());
            assertEquals("no-store",
                    route.required("cacheControl").textValue());
        }
        assertEquals(Set.of("execute", "status", "cancel", "acknowledge"), keys);
        JsonNode identity = suite.required("identity");
        assertEquals(Set.of("token", "leaseId", "epoch"),
                fieldNames(identity));
    }

    // 【補足】ツール v2 の全ケースを走査し、ID の重複がないこと、分類が Java と一致すること、
    // 「state が settled のときだけ result がある」という規則、状態・実行ステータス・分類の全種類が網羅されていることを確認する。
    @Test
    void consumesEveryToolOutcomeClassification() throws IOException {
        JsonNode suites = read(TOOL_FIXTURES).required("suites");
        assertEquals(4, suites.size());
        Set<String> classifications = new HashSet<>();
        Set<String> routes = new HashSet<>();
        Set<String> states = new HashSet<>();
        Set<String> executionStatuses = new HashSet<>();
        for (JsonNode suite : suites) {
            assertTrue(routes.add(suite.required("route").textValue()));
            Set<String> ids = new HashSet<>();
            for (JsonNode fixture : suite.required("cases")) {
                String id = fixture.required("id").textValue();
                assertTrue(ids.add(id), () -> "duplicate fixture id: " + id);
                int status = fixture.required("expected").required("status")
                        .intValue();
                String classification = fixture.required("expected")
                        .required("classification").textValue();
                assertEquals(classify(status), classification, id);
                classifications.add(classification);
                JsonNode body = fixture.required("expected").get("body");
                if (body != null) {
                    String state = body.required("state").textValue();
                    states.add(state);
                    assertEquals("settled".equals(state), body.has("result"), id);
                    if (body.has("result")) {
                        executionStatuses.add(body.required("result")
                                .required("executionStatus").textValue());
                    }
                }
            }
        }
        assertEquals(Set.of("execute", "status", "cancel", "acknowledge"), routes);
        assertEquals(Set.of("prepared", "executing", "cancel_requested",
                "settled", "acknowledged", "unknown"), states);
        assertEquals(Set.of("not_started", "success", "error", "cancelled"),
                executionStatuses);
        assertEquals(Set.of("ok", "credentials", "protocol", "identity",
                "incompatible"), classifications);
    }

    // 【補足】ツール v2 の要求本文（ルートごとのキー集合、reference は 4 キー）と応答本文
    // （settled / unknown / error 付き / カーソルなし要求）のキー集合を固定し、
    // JSON Schema の各定義が additionalProperties=false（閉じた形）であることを確認する。
    @Test
    void pinsClosedToolRequestAndResponseShapes() throws IOException {
        JsonNode suites = read(TOOL_FIXTURES).required("suites");
        for (JsonNode suite : suites) {
            String route = suite.required("route").textValue();
            JsonNode body = suite.required("canonicalRequest")
                    .required("body");
            Set<String> reference = fieldNames(
                    body.required("reference"));
            assertEquals(Set.of("sessionId", "promptId", "callId",
                    "argsDigest"), reference, route);
            switch (route) {
                case "execute" -> assertEquals(
                        Set.of("protocolVersion", "reference", "toolName",
                                "input"), fieldNames(body));
                case "status" -> assertEquals(
                        Set.of("protocolVersion", "reference",
                                "afterSequence"), fieldNames(body));
                case "cancel", "acknowledge" -> assertEquals(
                        Set.of("protocolVersion", "reference"),
                        fieldNames(body));
                default -> throw new AssertionError("unknown route " + route);
            }
        }
        JsonNode settled = findSuiteCase(suites, "status",
                "settled-with-result");
        assertEquals(Set.of("protocolVersion", "state", "result",
                "lastSequence"),
                fieldNames(settled.required("expected").required("body")));
        JsonNode unknown = findSuiteCase(suites, "status", "unknown-is-ok");
        assertEquals(Set.of("protocolVersion", "state"),
                fieldNames(unknown.required("expected").required("body")));
        JsonNode result = settled.required("expected").required("body")
                .required("result");
        assertEquals(Set.of("executionStatus", "responseParts"),
                fieldNames(result));
        JsonNode errorResult = findSuiteCase(suites, "status", "settled-with-error")
                .required("expected").required("body").required("result");
        assertEquals(Set.of("executionStatus", "responseParts", "error"),
                fieldNames(errorResult));
        assertEquals("error", errorResult.required("executionStatus").textValue());
        assertEquals(Set.of("message", "type"),
                fieldNames(errorResult.required("error")));
        JsonNode withoutCursor = findSuiteCase(suites, "status", "without-cursor")
                .required("request").required("body");
        assertEquals(Set.of("protocolVersion", "reference"),
                fieldNames(withoutCursor));

        JsonNode definitions = read(TOOL_SCHEMA).required("$defs");
        for (String name : new String[] {"executeRequestBody",
                "statusRequestBody", "cancelRequestBody",
                "acknowledgeRequestBody"}) {
            assertFalse(definitions.required(name)
                    .required("additionalProperties").booleanValue(), name);
        }
        assertFalse(definitions.required("toolResponseBody")
                .required("additionalProperties").booleanValue());
        assertFalse(definitions.required("reference")
                .required("additionalProperties").booleanValue());
    }

    private static JsonNode read(Path path) throws IOException {
        assertTrue(Files.isRegularFile(path), () -> "missing shared contract: " + path);
        return JSON.readTree(path.toFile());
    }

    // 【補足】他のテストクラス（HttpRuntimeTransportTest.setUp など）から契約ディレクトリを取得するための公開メソッド。
    public static Path contractDirectory() {
        return findContractDirectory();
    }

    // 【補足】テスト実行時のカレントディレクトリ（Maven ではモジュールのディレクトリ）から最大 6 階層まで親をたどり、
    // packages/cli/src/serve/contracts を探す。Java モジュールと TypeScript パッケージが同じリポジトリにある前提。
    private static Path findContractDirectory() {
        Path current = Path.of(System.getProperty("user.dir")).toAbsolutePath();
        for (int depth = 0; depth < 6 && current != null; depth++) {
            Path candidate = current.resolve(Path.of("packages", "cli", "src", "serve",
                    "contracts"));
            if (Files.isDirectory(candidate)) {
                return candidate;
            }
            current = current.getParent();
        }
        throw new AssertionError("cannot locate shared Managed Runtime contract fixtures");
    }

    private static JsonNode findCase(JsonNode cases, String id) {
        for (JsonNode fixture : cases) {
            if (id.equals(fixture.required("id").textValue())) {
                return fixture;
            }
        }
        throw new AssertionError("missing fixture: " + id);
    }

    private static JsonNode findSuiteCase(JsonNode suites, String route,
            String id) {
        for (JsonNode suite : suites) {
            if (route.equals(suite.required("route").textValue())) {
                return findCase(suite.required("cases"), id);
            }
        }
        throw new AssertionError("missing suite: " + route);
    }

    // 【補足】JSON オブジェクトのキー名の集合を返す（キー集合の比較で「閉じた形」を検証するため）。
    private static Set<String> fieldNames(JsonNode value) {
        Set<String> names = new HashSet<>();
        for (Map.Entry<String, JsonNode> field : value.properties()) {
            names.add(field.getKey());
        }
        return names;
    }

    // 【補足】フィクスチャに現れてよい状態コードだけを Java 実装の分類関数に通す。想定外の状態コードが
    // フィクスチャに追加されたら、分類規則の見直しが必要なのでテストを失敗させる。
    private static String classify(int status) {
        return switch (status) {
            case 200, 401, 403, 400, 413, 409, 404, 405 ->
                    HttpRuntimeTransport.classificationFor(status);
            default -> throw new AssertionError(
                    "unclassified fixture status: " + status);
        };
    }
}
