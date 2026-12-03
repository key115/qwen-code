package com.alibaba.qwen.code.managedagent.model;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.fasterxml.jackson.databind.JsonNode;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

// 【補足】このファイルの役割: セッション作成時に API で指定できる「モデル接続設定」（どの LLM プロバイダーの
// どのモデルに、どの URL と API キーでつなぐか、サンプリング設定は何か）を検証して保持する不変オブジェクト。
// - 生成: server の PublicAgentController / WebShellAgentController が SessionModelConfig.parse(request.modelConfig()) を呼ぶ。
// - 保存: persistence の ManagedSessionModelConfigs が digest() と暗号化した wireValue() を DB に保存し、
//   Harness へは wireValue() の形で渡す。
// - API キーを含むので、toString() は中身を出さない（ログへの秘密情報の漏えい防止）。
// - 不正な値は全て 400 invalid_model_config（どの項目が悪いかは返さない）。
public final class SessionModelConfig {
    // 【補足】受け付けるトップレベルのキー、対応プロトコル（API 形式）、generation_config 内で許すサンプリング項目。
    private static final Set<String> FIELDS = Set.of("protocol", "model", "base_url", "api_key", "generation_config");
    private static final Set<String> PROTOCOLS = Set.of("openai", "openai-responses", "anthropic", "gemini");
    private static final Set<String> SAMPLING = Set.of("temperature", "top_p", "top_k", "max_tokens",
            "presence_penalty", "frequency_penalty", "seed");
    private static final RequestDigests DIGESTS = new RequestDigests();
    private final Value value;

    // 【補足】コンストラクタは private。外部からは parse() でしか作れない（検証を必ず通すため）。
    // 正規化 JSON が 8192 バイトを超える設定は拒否する。
    private SessionModelConfig(Value value) {
        this.value = value;
        if (DIGESTS.byteLength(wireValue()) > 8192) {
            throw invalid();
        }
    }

    // 【補足】record の既定の toString() は全フィールド（API キーを含む）を出力してしまうので、上書きして伏せる。
    private record Value(String protocol, String model, String baseUrl,
            String apiKey, Generation generation) {
        @Override
        public String toString() {
            return "Value[redacted]";
        }
    }

    // 【補足】サンプリング設定。指定されなかった項目は null。wireValue() は null を除いた snake_case のマップを返す。
    private record Generation(Double temperature, Double topP, Integer topK,
            Integer maxTokens, Double presencePenalty, Double frequencyPenalty,
            Integer seed) {
        Map<String, Object> wireValue() {
            Map<String, Object> result = new TreeMap<>();
            put(result, "temperature", temperature);
            put(result, "top_p", topP);
            put(result, "top_k", topK);
            put(result, "max_tokens", maxTokens);
            put(result, "presence_penalty", presencePenalty);
            put(result, "frequency_penalty", frequencyPenalty);
            put(result, "seed", seed);
            return Collections.unmodifiableMap(result);
        }

        private static void put(Map<String, Object> target, String key,
                Object value) {
            if (value != null) {
                target.put(key, value);
            }
        }
    }

    // 【補足】API の JSON を検証して生成する。null（指定なし）なら null を返す。検証の手順:
    //   1. オブジェクトであり、既知のキーだけを含む
    //   2. protocol は openai / openai-responses / anthropic / gemini のいずれか
    //   3. model は 128 文字以内、base_url は http(s) でホストがあり、ユーザー情報・クエリ・フラグメントを含まない
    //      （URL に認証情報や余計なパラメータを紛れ込ませない）
    //   4. generation_config の各値は有限の数値で範囲内（temperature 0〜2、top_p 0〜1、penalty -2〜2、
    //      top_k / max_tokens は 1 以上の整数、seed は int 範囲の整数）
    public static SessionModelConfig parse(JsonNode node) {
        if (node == null) {
            return null;
        }
        if (!node.isObject()) {
            throw invalid();
        }
        node.fieldNames().forEachRemaining(key -> {
            if (!FIELDS.contains(key)) {
                throw invalid();
            }
        });
        String protocol = text(node, "protocol", 32);
        if (!PROTOCOLS.contains(protocol)) {
            throw invalid();
        }
        // The model id lands in ma_session.model_id VARCHAR(128), counted in
        // characters; the shared text rule still bans blank/control content.
        //
        // 日本語
        // モデル ID は文字数で制限する ma_session.model_id の
        // VARCHAR(128) に格納する。空白だけの値と制御文字は共通テキスト規則でも禁止する。
        String model = text(node, "model", 512);
        if (model.length() > 128) {
            throw invalid();
        }
        String baseUrl = text(node, "base_url", 2048);
        try {
            URI uri = URI.create(baseUrl);
            if (!("https".equals(uri.getScheme()) || "http".equals(uri.getScheme()))
                    || uri.getHost() == null || uri.getUserInfo() != null
                    || uri.getRawQuery() != null || uri.getRawFragment() != null) {
                throw invalid();
            }
        } catch (IllegalArgumentException invalid) {
            throw invalid();
        }
        String apiKey = text(node, "api_key", 4096);
        JsonNode generationNode = node.get("generation_config");
        Generation generation = null;
        if (generationNode != null) {
            if (!generationNode.isObject()) {
                throw invalid();
            }
            var sampling = new TreeMap<String, Object>();
            generationNode.fields().forEachRemaining(entry -> {
                String key = entry.getKey();
                JsonNode number = entry.getValue();
                if (!SAMPLING.contains(key) || !number.isNumber() || !Double.isFinite(number.doubleValue())) {
                    throw invalid();
                }
                double n = number.doubleValue();
                boolean integer = Set.of("top_k", "max_tokens", "seed").contains(key);
                if (integer && (n != Math.rint(n) || n < ("seed".equals(key) ? Integer.MIN_VALUE : 1)
                        || n > Integer.MAX_VALUE)
                        || "temperature".equals(key) && (n < 0 || n > 2)
                        || "top_p".equals(key) && (n < 0 || n > 1)
                        || key.endsWith("_penalty") && (n < -2 || n > 2)) {
                    throw invalid();
                }
                if (integer) {
                    sampling.put(key, (int) n);
                } else {
                    sampling.put(key, n);
                }
            });
            generation = new Generation((Double) sampling.get("temperature"),
                    (Double) sampling.get("top_p"), (Integer) sampling.get("top_k"),
                    (Integer) sampling.get("max_tokens"),
                    (Double) sampling.get("presence_penalty"),
                    (Double) sampling.get("frequency_penalty"),
                    (Integer) sampling.get("seed"));
        }
        return new SessionModelConfig(new Value(protocol, model, baseUrl,
                apiKey, generation));
    }

    // 【補足】必須の文字列項目を取り出す。空白のみ・UTF-8 で maximumBytes 超過・制御文字を含むものは拒否する。
    private static String text(JsonNode node, String name, int maximumBytes) {
        JsonNode field = node.get(name);
        if (field == null || !field.isTextual() || field.textValue().isBlank()
                || field.textValue().getBytes(StandardCharsets.UTF_8).length > maximumBytes
                || field.textValue().codePoints().anyMatch(Character::isISOControl)) {
            throw invalid();
        }
        return field.textValue();
    }

    public String baseUrl() {
        return value.baseUrl();
    }

    // 【補足】設定内容（API キー含む）の正規化ダイジェスト。同じ設定かどうかの比較に使い、DB にも保存される。
    public String digest() {
        return DIGESTS.digest(wireValue());
    }

    // 【補足】Harness へ渡す（および暗号化して保存する）ときの形式。キーは snake_case、変更不可のマップ。
    public Map<String, Object> wireValue() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("protocol", value.protocol());
        result.put("model", value.model());
        result.put("base_url", value.baseUrl());
        result.put("api_key", value.apiKey());
        if (value.generation() != null) {
            result.put("generation_config", value.generation().wireValue());
        }
        return Collections.unmodifiableMap(result);
    }

    @Override
    public String toString() {
        return "SessionModelConfig[redacted]";
    }

    private static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_model_config", "Invalid Session model configuration.");
    }
}
