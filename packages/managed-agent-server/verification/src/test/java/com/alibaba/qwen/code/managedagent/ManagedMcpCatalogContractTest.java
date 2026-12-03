package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: 公開 API の OpenAPI 定義にある PublicMcpCatalog スキーマ
// （Session が使える MCP サーバーごとのツール・リソース・プロンプト一覧）の契約テスト。
// - MCP（Model Context Protocol）サーバーへの接続情報（ヘッダー・環境変数・認可 grant・内部の世代番号など）は
//   秘匿・内部情報なので、公開カタログのスキーマでは受け付けないことを確認する。
// - OpenApiContract.validate() は違反メッセージのリストを返す（空＝適合）。

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedMcpCatalogContractTest {
    private static final OpenApiContract CONTRACT = OpenApiContract.load();
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】検証の流れ:
    // 1. 正しい形のカタログが適合すること。discovery は種類ごとの取得状況（complete / failed / partial）。
    // 2. connectionGeneration・runtime_binding_id・headers・env などの内部フィールドを足すと不適合になること。
    // 3. server_revision / catalog_revision は必須かつ 1 以上（欠落・0 はどちらも不適合）。
    // 4. 例外として catalog_revision は null を許す。まだ一度もカタログ取得が完了していない「保留中」の
    //    サーバーを表すためで、その場合 discovery は stale（古い・未確定）になる。
    @Test
    void catalogSchemaKeepsPublicRevisionsAndExcludesInternalConnectionData() throws Exception {
        ObjectNode catalog = (ObjectNode) JSON.readTree("""
                {"object":"agent.mcp_catalog","session_id":"6f1c7d7e-3a4b-4c2d-9e8f-0123456789ab","servers":[
                  {"server_id":"server","server_revision":2,"catalog_revision":3,
                   "tools":[{"name":"read","input_schema":{"type":"object"}}],
                   "resources":[{"name":"note","uri":"note:1","mime_type":"text/plain"}],
                   "prompts":[{"name":"greet","arguments":[{"name":"who","required":true}]}],
                   "discovery":{"tools":"complete","resources":"failed","prompts":"partial"}}]}
                """);
        assertThat(CONTRACT.validate("/components/schemas/PublicMcpCatalog", catalog)).isEmpty();
        for (String field : List.of("connectionGeneration", "runtime_binding_id", "configRevision", "grant", "headers", "env")) {
            ObjectNode leaked = catalog.deepCopy();
            ((ObjectNode) leaked.at("/servers/0")).put(field, "secret");
            assertThat(CONTRACT.validate("/components/schemas/PublicMcpCatalog", leaked)).as(field).isNotEmpty();
        }
        for (String field : List.of("server_revision", "catalog_revision")) {
            ObjectNode missing = catalog.deepCopy();
            ((ObjectNode) missing.at("/servers/0")).remove(field);
            assertThat(CONTRACT.validate("/components/schemas/PublicMcpCatalog", missing)).as(field).isNotEmpty();
            ObjectNode invalid = catalog.deepCopy();
            ((ObjectNode) invalid.at("/servers/0")).put(field, 0);
            assertThat(CONTRACT.validate("/components/schemas/PublicMcpCatalog", invalid)).as(field).isNotEmpty();
        }
        ObjectNode pending = catalog.deepCopy();
        ((ObjectNode) pending.at("/servers/0")).putNull("catalog_revision");
        ObjectNode discovery = (ObjectNode) pending.at("/servers/0/discovery");
        for (String kind : List.of("tools", "resources", "prompts")) {
            discovery.put(kind, "stale");
        }
        assertThat(CONTRACT.validate("/components/schemas/PublicMcpCatalog", pending)).isEmpty();
    }
}
