package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.adapter.memory.Mem0MemoryProvider;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Query;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.NullAndEmptySource;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: 外部メモリサービス Mem0 の HTTP クライアント実装
// adapters/.../adapter/memory/Mem0MemoryProvider.java の単体テスト。
// - 本物の Mem0 は使わず、JDK 標準の com.sun.net.httpserver.HttpServer で 127.0.0.1 の空きポートに
//   偽の Mem0 サーバーを立てる（handle() が Mem0 の API を最小限まねる）。
// - 検証の柱は 3 つ:
//   1. 設定の安全性: https 以外（ループバックを除く）の endpoint や不正な API キーを起動時に拒否する。
//   2. スコープ（namespace = Mem0 の user_id）の分離: 他スコープのメモリを読めない・消せない。
//   3. 失敗時の正直さ: 結果が確定できないときは "stored" / "deleted" と言わず "unknown" /
//      "unavailable" / "not_deleted" を返す（AI エージェントに誤った成功を伝えないため）。
class Mem0MemoryProviderTest {
    // 【補足】entries は偽サーバー内のメモリ保存領域（ID → {id, user_id, memory}）。deletes は DELETE 回数。
    // 以下の boolean / writeEvent は偽サーバーの「異常系の振る舞い」を各テストから切り替えるスイッチ:
    //   wrongScope      … GET 応答の user_id を "foreign" に差し替える（別スコープの行に見せる）
    //   changedContent  … GET 応答の memory を書き換える（削除前確認の内容不一致を起こす）
    //   loseWriteReply  … POST を保存だけして応答を返さない（応答喪失＝成功したか分からない状況）
    //   oversizedSearch … 検索応答を 70,000 文字にする（上限 64KiB 超え）
    //   writeEvent      … 書き込み応答に event（例 "UPDATE"）を付ける（ADD 以外は新規保存と見なせない）
    private final ObjectMapper json = new ObjectMapper();
    private final Map<String, Map<String, Object>> entries = new LinkedHashMap<>();
    private final AtomicInteger deletes = new AtomicInteger();
    private HttpServer server;
    private Mem0MemoryProvider provider;
    private JsonNode lastWrite;
    private JsonNode lastSearch;
    private boolean wrongScope;
    private boolean changedContent;
    private boolean loseWriteReply;
    private boolean oversizedSearch;
    private String writeEvent;

    // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる。テスト対象の provider はその
    // 実ポートの http://127.0.0.1 に向ける（ループバックなので http でも許可される）。
    @BeforeEach
    void setup() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", this::handle);
        server.start();
        provider = new Mem0MemoryProvider("http://127.0.0.1:" + server.getAddress().getPort(), "synthetic-key", json);
        // 【補足】"synthetic-key" はテスト用の偽 API キー。偽サーバーは "Token synthetic-key" 以外を 401 で拒否する。
    }

    @AfterEach
    void close() { server.stop(0); }

    // 【補足】MemoryModels.Query を組み立てるヘルパー。operation によって使う項目が違うため、
    // search なら検索語（"preference"）、remember なら保存内容、forget なら削除前に期待する内容
    // （expectedContent）だけを埋め、ほかは null にする。
    private Query query(String operation, String content, String id) {
        return new Query("workspace", "writer", 1, operation, "prompt", "call",
                "search".equals(operation) ? "preference" : null,
                "remember".equals(operation) ? content : null, id, "forget".equals(operation) ? content : null);
    }

    // 【補足】危険・不正な endpoint を拒否するか。順に: 非ループバックの http、ftp、ホスト欠落、
    // user-info（認証情報入り URL）、クエリ付き、フラグメント付き、空白のみ。
    // 認証トークンを平文や想定外の宛先に送らないための検査。
    @ParameterizedTest
    @ValueSource(strings = {"http://mem0.internal", "ftp://127.0.0.1", "https:/missing-host",
            // 【補足】（上の行の続き）ここから user-info・クエリ・フラグメント・空白のケース。
            "https://u:p@mem0.internal/", "https://mem0.internal/?tenant=x", "https://mem0.internal/#fragment", " "})
    void rejectsUnsafeEndpoints(String endpoint) {
        assertThatThrownBy(() -> new Mem0MemoryProvider(endpoint, "synthetic-key", json))
                .isInstanceOf(IllegalArgumentException.class);
    }

    // 【補足】API キーが null・空・空白のみ・改行（CR/LF）入りなら拒否するか。改行入りの値を
    // Authorization ヘッダーに入れると HTTP ヘッダーインジェクションになり得るため。
    @ParameterizedTest
    @NullAndEmptySource
    @ValueSource(strings = {" ", "synthetic\rkey", "synthetic\nkey"})
    void rejectsInvalidServiceCredentials(String key) {
        assertThatThrownBy(() -> new Mem0MemoryProvider("https://mem0.internal", key, json))
                // 【補足】endpoint は正しい値に固定し、API キーだけが拒否理由になるようにしている。
                .isInstanceOf(IllegalArgumentException.class);
    }

    // 【補足】正常系: https と、ループバック（localhost / 127.0.0.1 / [::1]）への http は許可される。
    @ParameterizedTest
    @ValueSource(strings = {"https://mem0.internal", "http://localhost", "http://127.0.0.1", "http://[::1]"})
    void acceptsHttpsAndLoopbackHttp(String endpoint) {
        assertThat(new Mem0MemoryProvider(endpoint, "synthetic-key", json)).isNotNull();
    }

    // 【補足】正常系の一連の流れ（remember → get → search → forget）で、Mem0 へ送る内容と
    // スコープ分離を確認する。
    //   - remember: infer=false（Mem0 側の LLM 要約をさせず原文保存）、user_id=スコープ、本文がそのまま送られる。
    //   - get: 同じスコープなら読めるが、scope-b からは "unavailable"（他スコープのメモリは見えない）。
    //   - search: filters.user_id にスコープが入り、件数上限 limit=5。scope-b の検索結果は空。
    //   - forget: 内容一致を確認してから削除し、実際に DELETE が 1 回だけ飛ぶ。
    @Test
    void usesVerifiedMem0ProtocolAndExactScopeForWriteReadSearchAndDelete() {
        var stored = provider.execute("scope-a", query("remember", "Use concise replies", null));
        assertThat(stored.status()).isEqualTo("stored");
        assertThat(lastWrite.path("infer").booleanValue()).isFalse();
        assertThat(lastWrite.path("user_id").textValue()).isEqualTo("scope-a");
        assertThat(lastWrite.path("messages").get(0).path("content").textValue()).isEqualTo("Use concise replies");
        assertThat(provider.execute("scope-a", query("get", null, stored.memoryId())).content()).isEqualTo("Use concise replies");
        assertThat(provider.execute("scope-b", query("get", null, stored.memoryId())).status()).isEqualTo("unavailable");
        assertThat(provider.execute("scope-a", query("search", null, null)).items()).hasSize(1);
        assertThat(lastSearch.path("filters").path("user_id").textValue()).isEqualTo("scope-a");
        assertThat(lastSearch.path("limit").intValue()).isEqualTo(5);
        assertThat(provider.execute("scope-b", query("search", null, null)).items()).isEmpty();
        assertThat(provider.execute("scope-a", query("forget", "Use concise replies", stored.memoryId())).status()).isEqualTo("deleted");
        assertThat(entries).isEmpty();
        assertThat(deletes).hasValue(1);
    }

    // 【補足】削除の安全装置の検証。次の 3 ケースはどれも "not_deleted" で、DELETE は一度も送られない:
    //   1. 別スコープ（scope-b）から削除しようとした
    //   2. サーバーが返した行の user_id が別スコープだった（wrongScope）
    //   3. 削除前に取得した内容が、モデルが見た内容と変わっていた（changedContent）
    // AI が古い情報を見たまま別のメモリを消してしまう事故を防ぐための確認。
    @Test
    void neverDeletesChangedContentOrForeignScope() {
        var stored = provider.execute("scope-a", query("remember", "Keep this", null));
        assertThat(provider.execute("scope-b", query("forget", "Keep this", stored.memoryId())).status()).isEqualTo("not_deleted");
        wrongScope = true;
        assertThat(provider.execute("scope-a", query("forget", "Keep this", stored.memoryId())).status()).isEqualTo("not_deleted");
        wrongScope = false;
        changedContent = true;
        assertThat(provider.execute("scope-a", query("forget", "Keep this", stored.memoryId())).status()).isEqualTo("not_deleted");
        assertThat(deletes).hasValue(0);
        assertThat(entries).hasSize(1);
    }

    // 【補足】(a) 書き込みはサーバーに届いた（entries に 1 件ある）のに応答が失われた場合、"stored" とも
    // 「失敗」とも言えないので "unknown" を返すこと。(b) 上限（64KiB）を超える検索応答は読み捨てて
    // "unavailable" にすること（巨大応答によるメモリ圧迫を防ぐ）。
    @Test
    void lostWriteResponseIsUnknownAndOversizedReadsAreUnavailable() {
        loseWriteReply = true;
        assertThat(provider.execute("scope-a", query("remember", "Synthetic", null)).status()).isEqualTo("unknown");
        assertThat(entries).hasSize(1);
        oversizedSearch = true;
        assertThat(provider.execute("scope-a", query("search", null, null)).status()).isEqualTo("unavailable");
    }

    // 【補足】(a) 書き込み応答の event が "ADD" 以外（"UPDATE" = 既存メモリの更新）なら新規保存と
    // 確定できないので "unknown"。(b) ".." のような危険なメモリ ID（パス・トラバーサルの恐れ）は
    // HTTP を送る前に "unavailable" にする。どちらも削除は発生しない。
    @Test
    void updateEventsAndUnsafeRecordIdentifiersCannotReportAStoredMemory() {
        writeEvent = "UPDATE";
        assertThat(provider.execute("scope-a", query("remember", "Synthetic", null)).status()).isEqualTo("unknown");
        assertThat(provider.execute("scope-a", query("get", null, "..")).status()).isEqualTo("unavailable");
        assertThat(deletes).hasValue(0);
    }

    // 【補足】偽 Mem0 サーバーのリクエスト処理。try-with-resources（try (exchange)）で、どの分岐で
    // return しても exchange が閉じられ応答が確定する。対応するエンドポイント:
    //   POST /v1/memories/          … メモリ追加（loseWriteReply なら本文なしで閉じて「応答喪失」を再現）
    //   POST /v2/memories/search/   … filters.user_id が一致するメモリを返す
    //   GET/DELETE /v1/memories/{id}/ … 1 件取得 / 削除（存在しなければ 404）
    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            if (!"Token synthetic-key".equals(exchange.getRequestHeaders().getFirst("Authorization"))) {
                respond(exchange, 401, Map.of("error", "unauthorized"));
                return;
            }
            String path = exchange.getRequestURI().getPath();
            if ("/v1/memories/".equals(path) && "POST".equals(exchange.getRequestMethod())) {
                lastWrite = json.readTree(exchange.getRequestBody());
                String id = UUID.randomUUID().toString();
                entries.put(id, Map.of("id", id, "user_id", lastWrite.path("user_id").textValue(),
                        "memory", lastWrite.path("messages").get(0).path("content").textValue()));
                if (loseWriteReply) {
                    return;
                }
                var response = new LinkedHashMap<>(entries.get(id));
                if (writeEvent != null) {
                    response.put("event", writeEvent);
                }
                respond(exchange, 200, Map.of("results", java.util.List.of(response)));
            } else if ("/v2/memories/search/".equals(path)) {
                lastSearch = json.readTree(exchange.getRequestBody());
                if (oversizedSearch) {
                    respond(exchange, 200, Map.of("extra", "x".repeat(70_000)));
                    return;
                }
                respond(exchange, 200, Map.of("results", entries.values().stream()
                        .filter(entry -> entry.get("user_id").equals(lastSearch.path("filters").path("user_id").textValue())).toList()));
            } else if (path.startsWith("/v1/memories/") && path.endsWith("/")) {
                String id = path.substring("/v1/memories/".length(), path.length() - 1);
                var value = entries.get(id);
                if (value == null) {
                    respond(exchange, 404, Map.of("error", "not_found"));
                }
                else if ("DELETE".equals(exchange.getRequestMethod())) {
                    deletes.incrementAndGet();
                    entries.remove(id);
                    respond(exchange, 200, Map.of("message", "deleted"));
                } else {
                    var copy = new LinkedHashMap<>(value);
                    if (wrongScope) {
                        copy.put("user_id", "foreign");
                    }
                    if (changedContent) {
                        copy.put("memory", "Changed after preview");
                    }
                    respond(exchange, 200, copy);
                }
            } else {
                respond(exchange, 404, Map.of("error", "not_found"));
            }
        }
    }

    // 【補足】value を JSON 化して、ステータスコード・Content-Type 付きで返すヘルパー。
    private void respond(HttpExchange exchange, int status, Object value) throws IOException {
        byte[] bytes = json.writeValueAsString(value).getBytes(StandardCharsets.UTF_8);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
    }
}
