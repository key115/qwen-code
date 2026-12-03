package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: 公開 API の OpenAPI 定義（openapi/managed-agent-public-api.openapi.json）にある
// PublicHookCatalog スキーマが「外部へ見せてよい Hook 情報だけ」を許すかを検証する契約テスト（contract test）。
// - Hook はツール実行前後などのイベントで動く処理。中身（プロンプト本文・コマンド・環境変数など）は
//   秘匿情報を含み得るため、公開カタログでは ID・イベント名・種類・動作フラグだけを返す設計になっている。
// - OpenApiContract（同ディレクトリ）がスキーマを読み込み、validate() が違反メッセージの一覧を返す
//   （空リスト＝適合）。サーバー実装ではなく「API 仕様そのもの」を検証している点に注意。

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

class ManagedHookCatalogContractTest {
    private static final OpenApiContract CONTRACT = OpenApiContract.load();
    private static final ObjectMapper JSON = new ObjectMapper();

    // 【補足】検証の流れ:
    // 1. 正しい形の公開カタログ JSON がスキーマに適合すること（違反が空）。
    // 2. prompt / command / headers / env など内部・秘匿用のフィールドを 1 つずつ足すと不適合になること
    //    （スキーマが additionalProperties を禁止して「閉じている」ことの確認。漏洩防止）。
    //    deepCopy() で毎回元の JSON を複製し、1 項目ずつ独立に試す。as(field) は失敗時にどの項目かを表示する。
    // 3. catalog_revision=0 は不正（リビジョンは 1 以上）。
    // 4. matcher に文字列ではなくオブジェクトを入れて秘匿値を紛れ込ませる形も拒否されること。
    @Test
    void closesThePublicCatalogAndExcludesPrivateRecipesAndExecutionFields() throws Exception {
        ObjectNode catalog = (ObjectNode) JSON.readTree("""
                {"object":"agent.hook_catalog","session_id":"6f1c7d7e-3a4b-4c2d-9e8f-0123456789ab","catalogs":[
                  {"catalog_id":"catalog-1","catalog_revision":1,"hooks":[
                    {"hook_id":"hook-1","event_name":"BeforeTool","type":"prompt","matcher":"shell",
                     "sequential":true,"async":false,"fail_closed":true,"once":true}]}]}
                """);
        assertThat(CONTRACT.validate("/components/schemas/PublicHookCatalog", catalog)).isEmpty();
        for (String field : List.of("prompt", "command", "headers", "env", "modulePath", "handler", "runtimeSessionId", "onceKey")) {
            ObjectNode leaked = catalog.deepCopy();
            ((ObjectNode) leaked.at("/catalogs/0/hooks/0")).put(field, "secret");
            assertThat(CONTRACT.validate("/components/schemas/PublicHookCatalog", leaked)).as(field).isNotEmpty();
        }
        ObjectNode invalid = catalog.deepCopy();
        ((ObjectNode) invalid.at("/catalogs/0")).put("catalog_revision", 0);
        assertThat(CONTRACT.validate("/components/schemas/PublicHookCatalog", invalid)).isNotEmpty();
        ObjectNode untyped = catalog.deepCopy();
        ((ObjectNode) untyped.at("/catalogs/0/hooks/0")).putObject("matcher").put("prompt", "secret");
        assertThat(CONTRACT.validate("/components/schemas/PublicHookCatalog", untyped)).isNotEmpty();
    }
}
