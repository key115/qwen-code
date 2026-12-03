package com.alibaba.qwen.code.managedagent.contracts.persistence;

import com.fasterxml.jackson.core.JsonFactory;
import com.fasterxml.jackson.core.StreamReadConstraints;
import com.fasterxml.jackson.core.StreamReadFeature;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.MapperFeature;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.HashSet;
import java.util.Set;

// 【補足】このファイルの役割: Workspace CSI（Kubernetes の永続ボリュームをワークスペースとして使う仕組み）の
// 「適用（application）」記録を JSON として厳格に読み書きするユーティリティ。
// persistence 配下の WorkspaceCsiApplicationStore / WorkspaceCsiReservationStore などが、DB に保存した JSON の
// 検証・復元に使う。証拠（evidence）として扱うデータなので、少しでも形が崩れていれば例外にする方針。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public final class WorkspaceCsiApplicationJson {
    // 【補足】読み込み用の Jackson ObjectMapper。重複キー禁止、ネスト深さ 64・文字列 32 MiB・数値 16 桁の上限、
    // 末尾に余計なトークンがあればエラー、と攻撃的な入力や破損データを弾く設定にしている。
    // TYPED はさらに型付き変換用に、未知のプロパティ・必須プロパティ欠落・null・型の暗黙変換（"1"→1 など）をすべて拒否する。
    private static final ObjectMapper JSON = new ObjectMapper(JsonFactory.builder()
            .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
            .streamReadConstraints(StreamReadConstraints.builder().maxNestingDepth(64)
                    .maxStringLength(32 * 1024 * 1024).maxNumberLength(16).build()).build())
            .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS);
    private static final ObjectMapper TYPED = JSON.copy()
            .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_MISSING_CREATOR_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_NULL_CREATOR_PROPERTIES)
            .enable(DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES)
            .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
            .disable(MapperFeature.ALLOW_COERCION_OF_SCALARS);

    private WorkspaceCsiApplicationJson() {
    }

    // 【補足】バイト列（最大 limit バイト）を UTF-8 として厳密にデコードし（不正なバイト列はエラー）、
    // JSON オブジェクトであることを確認して返す。
    public static JsonNode object(byte[] bytes, int limit) {
        require(bytes != null && bytes.length > 0 && bytes.length <= limit);
        try {
            String text = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString();
            JsonNode value = JSON.readTree(text);
            require(value != null && value.isObject());
            return value;
        } catch (IOException malformed) {
            throw new IllegalArgumentException("Invalid original CSI application JSON", malformed);
        }
    }

    // 【補足】JSON オブジェクトのフィールド名の集合が fields と完全一致するか検証する（余分も不足も不可）。
    public static void closed(JsonNode value, Set<String> fields) {
        require(value != null && value.isObject());
        Set<String> actual = new HashSet<>();
        value.fieldNames().forEachRemaining(actual::add);
        require(actual.equals(fields));
    }

    // 【補足】object() で検証した後、TYPED マッパーで指定クラス（主に record）に厳格に変換する。
    public static <T> T typedObject(byte[] bytes, int limit, Class<T> type) {
        JsonNode value = object(bytes, limit);
        try {
            return TYPED.treeToValue(value, type);
        } catch (IOException malformed) {
            throw new IllegalArgumentException("Invalid saved CSI application object", malformed);
        }
    }

    // 【補足】Base64 文字列をデコードする。デコード前に長さの上限を確認し、デコード後は
    // 再エンコードした結果が元の文字列と一致すること（正規形であること）まで確認する。
    // これにより、同じバイト列に対して表記揺れのある Base64 が保存されるのを防ぐ。
    public static byte[] base64(JsonNode value, int limit) {
        require(value != null && value.isTextual() && value.textValue().length() <= ((long) limit + 2) / 3 * 4);
        byte[] bytes = Base64.getDecoder().decode(value.textValue());
        require(bytes.length > 0 && bytes.length <= limit && Base64.getEncoder().encodeToString(bytes).equals(value.textValue()));
        return bytes;
    }

    public static byte[] encode(Object value) {
        try {
            return JSON.writeValueAsBytes(value);
        } catch (IOException error) {
            throw new IllegalArgumentException("Invalid original CSI application JSON", error);
        }
    }

    // 【補足】条件が偽なら IllegalArgumentException を投げる共通ヘルパー。
    public static void require(boolean valid) {
        if (!valid) {
            throw new IllegalArgumentException("Invalid original CSI application evidence");
        }
    }
}
