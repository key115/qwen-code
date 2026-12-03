package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ToolPublicationContract;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.fasterxml.jackson.databind.JsonNode;
import org.apache.commons.codec.digest.DigestUtils;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.UUID;
// 【補足】このファイルの役割: Workspace 復旧（recovery）・移行（migration）ワーカーとの RPC メッセージを
// 安全に読み取るための共通ヘルパー（static メソッドだけのユーティリティクラス）。
// - adapters の LocalRecoveryWorker が子プロセスからの 1 行 1 JSON の要求を parse() / positive() で検証する。
// - persistence の WorkspaceRecoveryReader などが text() / uuid() / hash() でフィールドを取り出し、
//   内容のハッシュ（SHA-256 の 16 進文字列）を照合する。
// - 不正な値はすべて RecoveryFailure（code 付きの例外）で拒否し、code はそのままワーカーへのエラー応答になる。
public final class WorkspaceRecoveryProtocol {
    // 【補足】1 メッセージの最大サイズ（16 MiB）とテキスト項目の最大長。悪意ある・壊れた入力でメモリを使い切らないための上限。
    private static final int MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
    private static final int MAX_TEXT_LENGTH = 8192;
    private WorkspaceRecoveryProtocol() { }
    // 【補足】サイズ上限を確認してから JSON として読む（ToolPublicationContract.readJson の厳格な読み取りを使う）。
    public static JsonNode parse(String text) {
        return parse(text.getBytes(StandardCharsets.UTF_8));
    }

    public static JsonNode parse(byte[] bytes) {
        check(bytes.length <= MAX_MESSAGE_BYTES, "message_too_large");
        return ToolPublicationContract.readJson(bytes);
    }

    // 【補足】field が「空でない文字列で 8192 文字以下」であることを確認して返す。違えば invalid_request。
    public static String text(JsonNode node, String field) {
        JsonNode value = node.path(field);
        check(value.isTextual() && !value.asText().isEmpty() && value.asText().length() <= MAX_TEXT_LENGTH, "invalid_request");
        return value.asText();
    }

    // 【補足】field が正の整数で、安全に扱える上限（MAX_SAFE_COUNTER。JS の Number で誤差なく表せる範囲）以下であることを確認する。
    public static long positive(JsonNode node, String field) {
        JsonNode value = node.path(field);
        check(value.isIntegralNumber() && value.canConvertToLong() && value.asLong() > 0
                && value.asLong() <= ManagedSessionStoreModels.MAX_SAFE_COUNTER, "invalid_request");
        return value.asLong();
    }

    // 【補足】field が正規形（小文字・ハイフン付き）の UUID 文字列であることを確認する。
    // UUID.fromString は大文字や省略形も受け付けるので、toString() と完全一致するかで正規形かを判定している。
    public static String uuid(JsonNode node, String field) {
        String value = text(node, field);
        try {
            check(UUID.fromString(value).toString().equals(value), "invalid_request");
        } catch (IllegalArgumentException error) {
            throw failure("invalid_request");
        }
        return value;
    }

    // 【補足】SHA-256 ハッシュを 16 進小文字の文字列で返す。
    public static String hash(String value) {
        return hash(value.getBytes(StandardCharsets.UTF_8));
    }

    public static String hash(byte[] bytes) {
        return HexFormat.of().formatHex(digest().digest(bytes));
    }

    public static MessageDigest digest() {
        try {
            return DigestUtils.getSha256Digest();
        } catch (IllegalArgumentException error) {
            throw new IllegalStateException(error);
        }
    }

    // 【補足】condition が false なら code 付きの RecoveryFailure を投げる、簡易的なアサーション。
    public static void check(boolean condition, String code) {
        if (!condition) {
            throw failure(code);
        }
    }

    // The deepest cause is not the verdict: a structural refusal keeps its
    // service code even when the discarded I/O cause sits deeper in the chain.
    //
    // 日本語
    // 最も深い原因（cause）が判定結果ではない。構造的な拒否は、破棄した I/O の原因が例外の連鎖のさらに
    // 深いところにあっても、自分のサービスコードを保つ。
    // 【補足】例外の cause を外側から順にたどり、最初に見つかった RecoveryFailure / RuntimeBrokerException の
    // コードを返す。どちらも無ければ "migration_failed"。WorkspaceMigrationMain が失敗記録のコードに使う。
    // `current != current.getCause()` は自己参照する cause での無限ループを防ぐ条件。
    public static String errorCode(Throwable error) {
        for (Throwable current = error; current != null && current != current.getCause();
                current = current.getCause()) {
            if (current instanceof RecoveryFailure failure) {
                return failure.code;
            }
            if (current instanceof RuntimeBrokerException failure) {
                return failure.getCode();
            }
        }
        return "migration_failed";
    }

    public static RecoveryFailure failure(String code) {
        return new RecoveryFailure(code);
    }

    // 【補足】復旧プロトコル上の拒否を表す例外。code は "invalid_request" や "message_too_large" などの機械可読なコード。
    public static final class RecoveryFailure extends IllegalStateException {
        public final String code;
        public RecoveryFailure(String code) {
            super("Workspace recovery: " + code);
            this.code = code;
        }
    }
}
