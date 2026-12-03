package com.alibaba.qwen.code.runtimebroker;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.JSONReader;
import com.alibaba.fastjson2.JSONWriter;

import java.nio.charset.StandardCharsets;
import java.util.Map;

// 【補足】このファイルの役割: Runtime Broker のプロトコルで使う JSON の読み書きユーティリティ
// （ライブラリは Alibaba の fastjson2）。HTTP リクエスト本文のパース（server の
// RuntimeBrokerHttpProtocol.java）や SSH 経由のメッセージ処理（runtime-ssh の SshConnectionManager.java）などで使われる。
// 不正な入力は 400 の RuntimeBrokerException に変換し、呼び出し側でそのまま HTTP エラーにできるようにしている。
public final class JsonCodec {
    // 【補足】static メソッドだけのユーティリティクラスなので、インスタンス化できないよう private コンストラクタにしている。
    private JsonCodec() {
    }

    // 【補足】値を UTF-8 の JSON バイト列にする。WriteNulls 指定で null のフィールドも省略せず出力する。
    public static byte[] encode(Object value) {
        return JSON.toJSONBytes(value, JSONWriter.Feature.WriteNulls);
    }

    // 【補足】バイト列を JSON オブジェクト（Map）としてパースし、不変 Map にして返す。
    // - DisableReferenceDetect: fastjson 独自の "$ref" 参照記法を解釈しない（外部入力で予期しない参照解決をさせない）
    // - JSON として壊れている、またはトップレベルがオブジェクトでない場合は 400 エラー
    // - context はエラーメッセージに入れる「何をパースしていたか」の説明
    public static Map<String, Object> parseObject(byte[] bytes, String context) {
        Object parsed;
        try {
            parsed = JSON.parseObject(new String(bytes, StandardCharsets.UTF_8),
                    JSONReader.Feature.DisableReferenceDetect);
        } catch (RuntimeException exception) {
            throw new RuntimeBrokerException(400, "runtime_broker_invalid_json",
                    context + " contains invalid JSON.", false, exception);
        }
        if (!(parsed instanceof Map)) {
            throw new RuntimeBrokerException(400, "runtime_broker_invalid_json",
                    context + " must be a JSON object.", false);
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> object = (Map<String, Object>) parsed;
        return BrokerValues.immutableMap(object);
    }

    // 【補足】object[field] が空でない文字列（BrokerValues.requireId の長さ・文字種制約を満たす）であることを要求して返す。
    // 満たさなければ 400 "runtime_broker_invalid_request"。
    public static String requiredString(Map<String, Object> object, String field,
            String context) {
        Object value = object.get(field);
        if (!(value instanceof String)) {
            throw invalid(context + "." + field
                    + " must be a non-empty string.");
        }
        try {
            return BrokerValues.requireId((String) value, field);
        } catch (IllegalArgumentException exception) {
            throw invalid(context + "." + field
                    + " must be a bounded non-empty string.");
        }
    }

    private static RuntimeBrokerException invalid(String message) {
        return new RuntimeBrokerException(400,
                "runtime_broker_invalid_request", message, false);
    }
}
