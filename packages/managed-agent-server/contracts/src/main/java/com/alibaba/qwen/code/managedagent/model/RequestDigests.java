package com.alibaba.qwen.code.managedagent.model;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.MapperFeature;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.databind.json.JsonMapper;
import org.apache.commons.codec.digest.DigestUtils;

// 【補足】このファイルの役割: 任意のオブジェクトを「正規化（canonical）した JSON」にしてから SHA-256 の
// ダイジェスト（"sha256:<16進>"）を計算するヘルパー。
// - 用途: 冪等キー付きリクエストの「同じキーで内容が違う要求」を検出する、モデル設定やエージェント定義の
//   内容が同一かを比較する、など。
// - server の ManagedAgentConfiguration が Bean として 1 つ作り、persistence の JdbcManagedUserMessageStore /
//   JdbcManagedAgentDefinitionStore などに注入する。SessionModelConfig は static に自前のインスタンスを持つ。
// - 注意: 保存済みのダイジェストと比較されるので、マッパーの設定を変えると過去のダイジェストと一致しなくなる。
public class RequestDigests {
    private final ObjectMapper canonicalMapper;

    // 【補足】プロパティ名とマップのキーをアルファベット順に並べるので、フィールドの宣言順やマップの挿入順が
    // 違っても同じ内容なら同じバイト列（＝同じダイジェスト）になる。
    public RequestDigests() {
        this.canonicalMapper = JsonMapper.builder()
                .enable(MapperFeature.SORT_PROPERTIES_ALPHABETICALLY)
                .enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS)
                .build();
    }

    public String digest(Object value) {
        try {
            byte[] encoded = canonicalMapper.writeValueAsBytes(value);
            return "sha256:" + DigestUtils.sha256Hex(encoded);
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException(
                    "Request cannot be canonicalized", error);
        }
    }

    // 【補足】正規化した JSON のバイト数。サイズ上限の検証に使う（例: SessionModelConfig は 8192 バイトまで）。
    public int byteLength(Object value) {
        try {
            return canonicalMapper.writeValueAsBytes(value).length;
        } catch (JsonProcessingException error) {
            throw new IllegalArgumentException("Request cannot be canonicalized", error);
        }
    }
}
