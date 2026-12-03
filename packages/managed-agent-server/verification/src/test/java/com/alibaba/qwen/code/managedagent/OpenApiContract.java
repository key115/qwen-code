package com.alibaba.qwen.code.managedagent;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.networknt.schema.Error;
import com.networknt.schema.SchemaLocation;
import com.networknt.schema.SchemaRegistry;
import com.networknt.schema.SchemaRegistryConfig;
import com.networknt.schema.dialect.Dialect;
import com.networknt.schema.dialect.Dialects;
import com.networknt.schema.keyword.AnnotationKeyword;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: 公開 API の OpenAPI 仕様書（contracts モジュールの
// src/main/resources/openapi/managed-agent-public-api.openapi.json）をテストから読み、
// 「仕様どおりの API が実装され、応答が仕様のスキーマに合っているか」を確かめるためのテスト用ヘルパー。
// - 利用元: PlannedTaskContractTest、ManagedHookCatalogContractTest、ManagedAgentServerIntegrationTest、
//   ManagedSessionDiagnosticsServiceTest など（OpenApiContract.load() で取得して使う）。
// - 主な機能:
//   1. operations(): 仕様の全エンドポイント（HTTP メソッド × パス）を列挙する。
//   2. plannedByProperty(): スキーマの各プロパティが「計画中（未実装）」かどうかを集計する。
//   3. requestPointer()/responsePointer(): リクエスト／応答スキーマの JSON Pointer を求める。
//   4. validate(): 実際の JSON が仕様のスキーマに合うかを networknt json-schema-validator で検査する。
// - 独自拡張キー x-qwen-implementation-status に "planned" と書かれた項目は、仕様には載っているが
//   まだ実装されていないことを表す（未指定なら "implemented" 扱い）。
final class OpenApiContract {
    // 【補足】クラスパス上の仕様ファイルの場所。METHODS は OpenAPI の paths 配下で操作として扱うキー
    // （parameters など操作以外のキーを除外するため）。
    static final String RESOURCE =
            "openapi/managed-agent-public-api.openapi.json";
    private static final Set<String> METHODS = Set.of("get", "put", "post",
            "patch", "delete");
    private static final String STATUS = "x-qwen-implementation-status";

    private final JsonNode spec;
    // 【補足】JSON Schema 検証器の設定。
    // - Draft 2020-12（OpenAPI 3.1 が採用する JSON Schema の版）を使う。
    // - 未知のキーワード（x-qwen-... や OpenAPI 固有の example など）はエラーにせず注釈として無視する。
    // - formatAssertionsEnabled(true): "format": "date-time" などの書式も実際に検査する
    //   （既定では format は注釈扱いで検査されない）。
    private final SchemaRegistry registry = SchemaRegistry.withDefaultDialect(
            Dialect.builder(Dialects.getDraft202012())
                    .unknownKeywordFactory((keyword, context) ->
                            new AnnotationKeyword(keyword))
                    .build(),
            builder -> builder.schemaRegistryConfig(SchemaRegistryConfig
                    .builder().formatAssertionsEnabled(true).build()));

    // 【補足】API 操作 1 件分の情報。record は Java 16 以降の不変データクラス（コンストラクタ・getter・
    // equals 等が自動生成される）。status は "implemented" か "planned"、node は仕様上の操作定義そのもの。
    record Operation(String method, String path, String operationId,
            String status, JsonNode node) {
    }

    private OpenApiContract(JsonNode spec) {
        this.spec = spec;
    }

    // 【補足】クラスパスから仕様 JSON を読み込んで生成する。読み込み失敗はチェック例外 IOException を
    // UncheckedIOException に包んで投げ、static フィールド初期化でもそのまま使えるようにしている。
    static OpenApiContract load() {
        try (InputStream input = OpenApiContract.class.getClassLoader()
                .getResourceAsStream(RESOURCE)) {
            return new OpenApiContract(new ObjectMapper().readTree(input));
        } catch (IOException error) {
            throw new UncheckedIOException(error);
        }
    }

    // 【補足】paths の各パスについて get/put/post/patch/delete の定義を Operation に変換して返す。
    // メソッド名は大文字（"GET" など）にそろえ、status 未指定なら "implemented" とみなす。
    List<Operation> operations() {
        List<Operation> operations = new ArrayList<>();
        for (Map.Entry<String, JsonNode> path
                : spec.get("paths").properties()) {
            for (Map.Entry<String, JsonNode> method
                    : path.getValue().properties()) {
                if (METHODS.contains(method.getKey())) {
                    JsonNode node = method.getValue();
                    operations.add(new Operation(
                            method.getKey().toUpperCase(), path.getKey(),
                            node.get("operationId").asText(),
                            node.path(STATUS).asText("implemented"), node));
                }
            }
        }
        return operations;
    }

    // 【補足】operationId で操作を 1 件探す。見つからなければ例外（テストの書き間違いをすぐ気付けるように）。
    Operation operation(String operationId) {
        return operations().stream()
                .filter(operation -> operation.operationId()
                        .equals(operationId))
                .findFirst().orElseThrow(() -> new IllegalArgumentException(
                        "Unknown operation " + operationId));
    }

    private static boolean planned(JsonNode node) {
        return "planned".equals(node.path(STATUS).asText());
    }

    // 【補足】components/schemas/<schemaName> のプロパティ名 → 「計画中か」の対応表を返す。
    // $ref・oneOf・allOf をたどって全プロパティを集める（collectProperties）。
    Map<String, Boolean> plannedByProperty(String schemaName) {
        Map<String, Boolean> properties = new LinkedHashMap<>();
        collectProperties(spec.at("/components/schemas/" + schemaName),
                properties);
        return properties;
    }

    // 【補足】再帰的にプロパティを収集する。
    //   - $ref があれば参照先（"#/components/..." の先頭 "#" を除いた JSON Pointer）へ移って続ける。
    //   - 同じ名前のプロパティが複数の分岐に現れたら Boolean::logicalAnd で合成する
    //     → どれか 1 つでも実装済みなら「計画中ではない」と判定される。
    private void collectProperties(JsonNode schema,
            Map<String, Boolean> properties) {
        if (schema.has("$ref")) {
            collectProperties(spec.at(schema.get("$ref").asText()
                    .substring(1)), properties);
            return;
        }
        for (Map.Entry<String, JsonNode> field
                : schema.path("properties").properties()) {
            properties.merge(field.getKey(), planned(field.getValue()),
                    Boolean::logicalAnd);
        }
        for (String combinator : List.of("oneOf", "allOf")) {
            for (JsonNode member : schema.path(combinator)) {
                collectProperties(member, properties);
            }
        }
    }

    // 【補足】JSON リクエストボディのスキーマを指す JSON Pointer を返す（ボディが無い操作なら null）。
    // "application~1json" は JSON Pointer のエスケープ規則で "/" を "~1" と書いたもの。
    String requestPointer(Operation operation) {
        String pointer = operationPointer(operation)
                + "/requestBody/content/application~1json/schema";
        return spec.at(pointer).isMissingNode() ? null : pointer;
    }

    // 【補足】指定ステータスの応答定義の JSON Pointer を返す。応答が $ref（共通応答
    // components/responses/... への参照）なら参照先の Pointer を返す。定義が無ければ null。
    String responsePointer(Operation operation, int status) {
        String pointer = operationPointer(operation) + "/responses/"
                + status;
        JsonNode response = spec.at(pointer);
        if (response.has("$ref")) {
            return response.get("$ref").asText().substring(1);
        }
        return response.isMissingNode() ? null : pointer;
    }

    JsonNode node(String pointer) {
        return spec.at(pointer);
    }

    // 【補足】instance（実際の JSON）を、仕様ファイル内 pointer の位置にあるスキーマで検証し、
    // 違反の一覧を返す（空リストなら適合）。"classpath:<ファイル>#<Pointer>" 形式でスキーマを指定するので、
    // スキーマ内の $ref も同じファイル内で正しく解決される。
    List<Error> validate(String pointer, JsonNode instance) {
        return registry.getSchema(SchemaLocation.of(
                "classpath:" + RESOURCE + "#" + pointer))
                .validate(instance);
    }

    // 【補足】操作定義の JSON Pointer を作る。パス中の "~" と "/" を JSON Pointer 用に "~0"・"~1" へ
    // エスケープする（順番が重要: 先に "~" を置換しないと "~1" の "~" まで二重に置換されてしまう）。
    // 例: GET /v1/sessions → "/paths/~1v1~1sessions/get"
    private static String operationPointer(Operation operation) {
        return "/paths/" + operation.path().replace("~", "~0")
                .replace("/", "~1") + "/" + operation.method().toLowerCase();
    }
}
