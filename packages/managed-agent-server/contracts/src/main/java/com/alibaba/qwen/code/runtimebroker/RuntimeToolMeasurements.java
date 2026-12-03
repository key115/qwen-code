package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedToolMeasurements;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.codec.digest.DigestUtils;

import java.math.BigDecimal;
import java.math.MathContext;
import java.math.RoundingMode;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: 「結果プロトコル v4（計測付き）」のツール実行結果に付く診断メタデータ（diagnostics）を扱う。
// v4 では Runtime がツール結果に計測値（measurements: 実行時間やサイズ等）と結果ダイジェスト（SHA-256）を付けて返し、
// Broker はダイジェストを再計算して改ざん・破損がないかを検証してから、結果に "diagnostics" フィールドとして添付する。
// 呼び出し元: runtime-broker の RuntimeBrokerService.java / RuntimeToolAcknowledgements.java、
// persistence の JdbcToolExecutionRepository.java など。
// canonical() は TypeScript 側（packages/core/src/managed-runtime の計測処理）と同じ「正規化 JSON」を作るための実装で、
// 言語間でダイジェストを一致させるため、JavaScript の JSON.stringify と数値表記の規則を忠実に再現している。

/** Private v4 transport metadata; never part of a legacy tool-result envelope. （v4 通信専用の内部メタデータ。旧来のツール結果エンベロープには決して含めない） */
public final class RuntimeToolMeasurements {
    public static final String FIELD = "diagnostics";

    // 【補足】diagnostics フィールドの中身。wireValue() で通信用の Map に変換する。
    public record Metadata(Object protocolVersion, Object executionProtocol,
            Object measurements, Object resultDigest) {
        public Map<String, Object> wireValue() {
            Map<String, Object> wire = new LinkedHashMap<>();
            wire.put("protocolVersion", protocolVersion);
            wire.put("executionProtocol", executionProtocol);
            wire.put("measurements", measurements);
            wire.put("resultDigest", resultDigest);
            return BrokerValues.immutableMap(wire);
        }
    }

    private RuntimeToolMeasurements() {}

    // 【補足】要求（reference）が結果プロトコル v4 を選んでいるか。
    public static boolean selected(Map<String, Object> reference) {
        return Integer.valueOf(4).equals(reference.get("resultProtocol"));
    }

    // 【補足】実行プロトコルの版を判定する。deferred_v3 dispatch または runtimeProtocol=3 なら 3、それ以外は 2。
    public static int executionProtocol(Map<String, Object> reference) {
        return "deferred_v3".equals(reference.get("dispatchMode"))
                        || Integer.valueOf(3).equals(reference.get("runtimeProtocol"))
                ? 3
                : 2;
    }

    // 【補足】v4 を使うには、セッションのスコープが計測付きプロファイル（WorkspaceExecutionProfile.isMeasured）であること。
    // そうでなければ 501（未対応）。
    public static void requireProfile(RuntimeSession session) {
        if (session == null
                || !WorkspaceExecutionProfile.isMeasured(
                        session.getScope().getCapabilityDigest())) {
            throw new RuntimeBrokerException(
                    501,
                    "runtime_tool_v4_unsupported",
                    "Runtime measurement profile is unavailable.",
                    false);
        }
    }

    // 【補足】結果から diagnostics を取り除いた「素の結果」を返す。
    public static Map<String, Object> base(Map<String, Object> result) {
        Map<String, Object> base = new LinkedHashMap<>(result);
        base.remove(FIELD);
        return BrokerValues.immutableMap(base);
    }

    // 【補足】結果に diagnostics を添付する。手順:
    // 1. digest が 64 桁の小文字 16 進文字列であることを確認
    // 2. {executionProtocol, result, measurements} を正規化 JSON にして SHA-256 を計算し、digest と一致するか確認
    //    （一致しなければ Runtime の応答が不正として 502）
    // 3. measurements があれば形式を検証（ManagedToolMeasurements.requireMeasurements）
    // 4. 結果のコピーに "diagnostics" を追加して不変 Map で返す
    public static Map<String, Object> attach(
            int protocol, Map<String, Object> result, Object measurements, Object digest) {
        if (!(digest instanceof String value) || !value.matches("[0-9a-f]{64}")) {
            throw new RuntimeBrokerException(
                    502, "runtime_tool_v4_invalid", "Measured result digest is invalid.", false);
        }
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("executionProtocol", protocol);
        body.put("result", result);
        body.put("measurements", measurements);
        JsonNode node =
                ManagedExtensionRecordStore.parse(
                        new String(JsonCodec.encode(body), StandardCharsets.UTF_8));
        if (node == null
                || !value.equals(DigestUtils.sha256Hex(canonical(node)))) {
            throw new RuntimeBrokerException(
                    502, "runtime_tool_v4_invalid", "Measured result digest conflicts.", false);
        }
        if (measurements != null) {
            JsonNode measured = node.get("measurements");
            ManagedToolMeasurements.requireMeasurements(measured);
        }
        Metadata metadata = new Metadata(4, protocol, measurements, value);
        Map<String, Object> combined = new LinkedHashMap<>(result);
        combined.put(FIELD, metadata.wireValue());
        return BrokerValues.immutableMap(combined);
    }

    // 【補足】保存済み結果から diagnostics を取り出す。キー集合が正確に 4 つでなければ 409（元の計測結果が無い）。
    public static Metadata metadata(Map<String, Object> result) {
        Object raw = result.get(FIELD);
        if (!(raw instanceof Map<?, ?> map)
                || !map.keySet()
                        .equals(
                                Set.of(
                                        "protocolVersion",
                                        "executionProtocol",
                                        "measurements",
                                        "resultDigest"))) {
            throw new RuntimeBrokerException(
                    409,
                    "runtime_tool_measurements_missing",
                    "Original measured result is unavailable.",
                    false);
        }
        return new Metadata(map.get("protocolVersion"), map.get("executionProtocol"),
                map.get("measurements"), map.get("resultDigest"));
    }

    // 【補足】JSON を正規化した文字列にする（ダイジェスト計算用）。規則:
    // - オブジェクトはキーを文字列順にソートし、空白なしで出力
    // - 配列は順序どおり、文字列は quote() でエスケープ、数値は canonicalNumber() で JS と同じ表記
    // - null / boolean はそのまま。それ以外（不正なノード）は 502
    // 例: {"b":1,"a":[true,"x"]} → {"a":[true,"x"],"b":1}
    public static String canonical(JsonNode node) {
        requireValid(node != null);
        if (node.isObject()) {
            List<String> fields = new ArrayList<>();
            node.fieldNames().forEachRemaining(fields::add);
            fields.sort(String::compareTo);
            List<String> entries = new ArrayList<>();
            for (String field : fields) {
                entries.add(quote(field) + ":" + canonical(node.get(field)));
            }
            return "{" + String.join(",", entries) + "}";
        }
        if (node.isArray()) {
            List<String> entries = new ArrayList<>();
            node.forEach(child -> entries.add(canonical(child)));
            return "[" + String.join(",", entries) + "]";
        }
        if (node.isTextual()) {
            return quote(node.textValue());
        }
        if (node.isNumber()) {
            return canonicalNumber(node.doubleValue());
        }
        requireValid(node.isNull() || node.isBoolean());
        return node.toString();
    }

    // 【補足】数値を JavaScript の Number#toString と同じ表記にする。
    // - 0 は "0"（-0 も "0"）、NaN/Infinity は不正
    // - 指数が -6 以上 21 未満なら通常表記（例: 0.000001, 100）、それ以外は指数表記（例: 1e+21, 1e-7）
    // - precision==2 の分岐は、Java の Double.toString が 2 桁で表す値でも、1 桁で同じ double に戻る
    //   （最短表現がある）場合はそちらを選ぶための補正。JS は常に最短の往復可能表現を使うため【推測】。
    private static String canonicalNumber(double value) {
        requireValid(Double.isFinite(value));
        if (value == 0) {
            return "0";
        }
        double magnitude = Math.abs(value);
        BigDecimal decimal = BigDecimal.valueOf(magnitude).stripTrailingZeros();
        if (decimal.precision() == 2) {
            BigDecimal exact = new BigDecimal(magnitude);
            BigDecimal lower = exact.round(new MathContext(1, RoundingMode.FLOOR)).stripTrailingZeros();
            BigDecimal upper = exact.round(new MathContext(1, RoundingMode.CEILING)).stripTrailingZeros();
            boolean lowerMatches = lower.doubleValue() == magnitude;
            if (lowerMatches) {
                decimal = lower;
            }
            if (upper.doubleValue() == magnitude) {
                int distance = upper.subtract(exact).abs().compareTo(lower.subtract(exact).abs());
                if (!lowerMatches || distance < 0 || distance == 0 && !upper.unscaledValue().testBit(0)) {
                    decimal = upper;
                }
            }
        }
        int exponent = decimal.precision() - decimal.scale() - 1;
        String encoded;
        if (exponent >= -6 && exponent < 21) {
            encoded = decimal.toPlainString();
        } else {
            String digits = decimal.unscaledValue().toString();
            encoded = digits.substring(0, 1) + (digits.length() == 1 ? "" : "." + digits.substring(1))
                    + "e" + (exponent < 0 ? "" : "+") + exponent;
        }
        return value < 0 ? "-" + encoded : encoded;
    }

    // 【補足】文字列を JSON.stringify と同じ規則でエスケープする。
    // 制御文字（0x20 未満）と、ペアになっていないサロゲート（不正な UTF-16）は「バックスラッシュ + u + 16 進 4 桁」の形式にする。
    private static String quote(String text) {
        StringBuilder result = new StringBuilder("\"");
        for (int index = 0; index < text.length(); index++) {
            char value = text.charAt(index);
            switch (value) {
                case '"', '\\' -> result.append('\\').append(value);
                case '\b' -> result.append("\\b");
                case '\f' -> result.append("\\f");
                case '\n' -> result.append("\\n");
                case '\r' -> result.append("\\r");
                case '\t' -> result.append("\\t");
                default -> {
                    if (value < 0x20 || Character.isSurrogate(value)
                            && !(Character.isHighSurrogate(value) && index + 1 < text.length()
                                    && Character.isLowSurrogate(text.charAt(index + 1)))
                            && !(Character.isLowSurrogate(value) && index > 0
                                    && Character.isHighSurrogate(text.charAt(index - 1)))) {
                        result.append("\\u");
                        for (int shift = 12; shift >= 0; shift -= 4) {
                            result.append(Character.forDigit((value >> shift) & 15, 16));
                        }
                    } else {
                        result.append(value);
                    }
                }
            }
        }
        return result.append('"').toString();
    }

    private static void requireValid(boolean condition) {
        if (!condition) {
            throw new RuntimeBrokerException(
                    502, "runtime_tool_v4_invalid", "Measured result digest is invalid.", false);
        }
    }
}
