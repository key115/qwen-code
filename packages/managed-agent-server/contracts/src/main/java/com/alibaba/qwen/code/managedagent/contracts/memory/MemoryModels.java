package com.alibaba.qwen.code.managedagent.contracts.memory;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import org.apache.commons.lang3.StringUtils;

import java.util.List;
import java.util.Set;

// 【補足】このファイルの役割: 個人メモリ（personal memory）機能で使うデータ型（record）と
// 入力検証ヘルパーをまとめたクラス。インスタンス化しない定数・型の入れ物（private コンストラクタ）。
// - Store / StoreList: メモリストア（メモリの保存先）。API /v1/agents/memory-stores で作成・一覧
// - Query: エージェント（ランタイム）からのメモリ操作要求。内部 API
//   /internal/managed-session-store/v1/sessions/{sessionId}/memory:query で受け取る
// - Result: 操作結果。Admission: DB で受理（冪等性レシート作成）した結果
// 利用箇所: control-plane/.../memory/ManagedMemoryService、persistence/.../ManagedMemoryStore、
// adapters/.../adapter/memory/Mem0MemoryProvider。
public final class MemoryModels {
    private MemoryModels() { }

    public record Store(String id, @JsonProperty("created_at") long createdAt) { }
    public record StoreList(List<Store> data) { }

    // 【補足】メモリ操作要求。workspaceId / writerId / writerGeneration はセッションの書き込み権限
    // （どのランタイムの何世代目か）の確認に使う。inputId / callId は「どの入力の、どのツール呼び出しか」で、
    // 冪等性キー（同じ呼び出しの再送を二重実行しない）になる。
    // operation によって必要な項目が異なる:
    //   binding  … 他の項目はすべて null（セッションに紐づくストアを問い合わせるだけ）
    //   recall   … query（512 文字まで）。search … query（2000 文字まで）
    //   remember … content（4000 文字まで）
    //   get      … memoryId。forget … memoryId と expectedContent（削除前の内容確認用）
    public record Query(String workspaceId, String writerId, long writerGeneration,
            String operation, String inputId, String callId, String query, String content,
            String memoryId, String expectedContent) {
        public void validate() {
            if (!text(workspaceId, 512) || !text(writerId, 512) || writerGeneration < 1
                    // 【補足】9007199254740991 は JavaScript の Number.MAX_SAFE_INTEGER（2^53-1）。
                    // TypeScript 側のランタイムが数値を正確に扱える範囲に制限している。
                    || writerGeneration > 9007199254740991L || operation == null
                    || !Set.of("binding", "recall", "search", "remember", "get", "forget").contains(operation)) {
                throw invalid();
            }
            if ("binding".equals(operation)) {
                if (inputId != null || callId != null || query != null || content != null
                        || memoryId != null || expectedContent != null) {
                    throw invalid();
                }
                return;
            }
            if (!text(inputId, 512) || !text(callId, 512)
                    || ("recall".equals(operation) || "search".equals(operation))
                        && !text(query, "recall".equals(operation) ? 512 : 2000)
                    || "remember".equals(operation) && !text(content, 4000)
                    || ("get".equals(operation) || "forget".equals(operation)) && !identifier(memoryId)
                    || "forget".equals(operation) && !text(expectedContent, 4000)) {
                throw invalid();
            }
        }
    }

    public record Item(String memoryId, String content) { }

    // 【補足】操作結果。null の項目は JSON に出力しない（@JsonInclude NON_NULL）。
    // ファクトリメソッドで用途別に作る: status（状態のみ）、binding（紐づくストア ID と有効か）、
    // items（検索結果。status は "ok"）、entry（found/stored/deleted と対象 ID・本文）。
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record Result(String status, List<Item> items, String memoryId, String content,
            Boolean enabled, String memoryStoreId) {
        public static Result status(String value) { return new Result(value, null, null, null, null, null); }
        public static Result binding(String store) { return new Result(null, null, null, null, store != null, store); }
        public static Result items(List<Item> items) { return new Result("ok", List.copyOf(items), null, null, null, null); }
        public static Result entry(String status, String id, String content) {
            return new Result(status, null, id, content, null, null);
        }
    }

    // 【補足】DB（ManagedMemoryStore.admit）で受理した結果。key は冪等性キー、digest は引数のハッシュで、
    // 同じ key で引数が違えば競合エラーにする。replay が非 null なら、過去に処理済みなので
    // プロバイダー（Mem0）を呼ばずにその結果をそのまま返す。
    public record Admission(String tenantId, String sessionId, String storeId, String namespace,
            String key, String digest, Query query, Result replay) { }

    // 【補足】空白のみでなく、コードポイント数（サロゲートペアを 1 文字と数える）が limit 以下で、
    // 対になっていない不正なサロゲート文字を含まないテキストかを判定する。
    public static boolean text(String value, int limit) {
        if (StringUtils.isBlank(value) || value.codePointCount(0, value.length()) > limit) {
            return false;
        }
        for (int i = 0; i < value.length(); i++) {
            char character = value.charAt(i);
            if (Character.isHighSurrogate(character)) {
                if (++i >= value.length() || !Character.isLowSurrogate(value.charAt(i))) {
                    return false;
                }
            } else if (Character.isLowSurrogate(character)) {
                return false;
            }
        }
        return true;
    }

    // 【補足】メモリ ID として安全な文字列か（英数字と . _ : - の 1〜256 文字、"." と ".." は不可）。
    // URL パスに埋め込むため、パス・トラバーサルにつながる値を拒否する。
    public static boolean identifier(String value) {
        return value != null && value.matches("[A-Za-z0-9._:-]{1,256}")
                && !".".equals(value) && !"..".equals(value);
    }

    // 【補足】不正なメモリ要求を表す 400 エラーを作る（呼び出し側で throw する）。
    public static ManagedAgentException invalid() {
        return new ManagedAgentException(400, "invalid_memory_request", "Invalid memory request.");
    }
}
