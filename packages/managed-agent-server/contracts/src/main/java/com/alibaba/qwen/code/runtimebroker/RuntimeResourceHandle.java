package com.alibaba.qwen.code.runtimebroker;

import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.Objects;

// 【補足】このファイルの役割: Runtime を動かしている実体リソース（例: コンテナ、プロセス、リモートノード）を
// スケジューラー（プロビジョナー）が識別するためのハンドル。kind（種類）＋ version（形式の版）＋ value（JSON）で表す。
// DB に JSON 文字列として保存され、Runtime の停止・回収（RuntimeProvisioner の停止系メソッド）や
// RuntimeDrainReceipt / RuntimeRecoveryEvidence の照合に使われる。
// 認証情報（パスワードやトークン）は含めない設計。64 KiB を超える値は拒否する。

/** Versioned scheduler-owned identity without credential material. （スケジューラーが所有する、バージョン付きの識別情報。認証情報は含まない） */
public final class RuntimeResourceHandle {
    private static final int MAXIMUM_BYTES = 64 * 1024;
    private final String kind;
    private final int version;
    private final Map<String, Object> value;
    private final String json;

    public RuntimeResourceHandle(String kind, int version,
            Map<String, Object> value) {
        this.kind = BrokerValues.requireId(kind, "kind");
        if (version <= 0) {
            throw new IllegalArgumentException("version must be positive");
        }
        if (value == null) {
            throw new IllegalArgumentException("value is required");
        }
        // 【補足】不変 Map にコピーしたうえで JSON 化し、そのサイズを検査する。JSON 文字列は equals の比較にも使う。
        this.value = BrokerValues.immutableMap(value);
        byte[] encoded = JsonCodec.encode(this.value);
        if (encoded.length == 0 || encoded.length > MAXIMUM_BYTES) {
            throw new IllegalArgumentException(
                    "resource handle exceeds its size limit");
        }
        this.json = new String(encoded, StandardCharsets.UTF_8);
        this.version = version;
    }

    public String getKind() {
        return kind;
    }

    public int getVersion() {
        return version;
    }

    public Map<String, Object> getValue() {
        return value;
    }

    public String toJson() {
        return json;
    }

    public static RuntimeResourceHandle fromJson(String kind, int version,
            String json) {
        if (json == null || json.isBlank()) {
            throw new IllegalArgumentException("resource handle is required");
        }
        return new RuntimeResourceHandle(kind, version,
                JsonCodec.parseObject(json.getBytes(StandardCharsets.UTF_8),
                        "Runtime resource handle"));
    }

    // 【補足】equals/hashCode は kind・version・JSON 文字列で比較する（値オブジェクトとしての等価性）。
    // Map をそのまま比較せず JSON 文字列を使うので、数値の型違い（Integer と Long）などの差も区別される。
    @Override
    public boolean equals(Object candidate) {
        if (this == candidate) {
            return true;
        }
        if (!(candidate instanceof RuntimeResourceHandle)) {
            return false;
        }
        RuntimeResourceHandle other = (RuntimeResourceHandle) candidate;
        return version == other.version && kind.equals(other.kind)
                && json.equals(other.json);
    }

    @Override
    public int hashCode() {
        return Objects.hash(kind, version, json);
    }
}
