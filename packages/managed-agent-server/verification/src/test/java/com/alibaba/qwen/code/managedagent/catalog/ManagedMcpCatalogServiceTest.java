package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ManagedMcpCatalogService（control-plane の catalog パッケージ）の単体テスト。
// このサービスは、セッションに接続された MCP（Model Context Protocol: 外部ツール・リソース・プロンプトを
// エージェントに提供するプロトコル）サーバーごとの「カタログ」（tools / resources / prompts の一覧）を
// 公開 API 向け JSON にして返す。
// 検証の要点:
// 1. 認証情報などの機密フィールドを出さず、表示用フィールドだけを snake_case で返すこと
// 2. 複数ある mcp_configuration 記録から「公開済みカタログを持つ最新リビジョン」を選ぶこと
// 3. 古くなった/未公開のカタログを "stale" と正直に示すこと
// 4. 権限チェックを記録の読み出しより先に行うこと
class ManagedMcpCatalogServiceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final JdbcManagedExtensionRecordStore records = mock(JdbcManagedExtensionRecordStore.class);
    private final ManagedMcpCatalogService service = new ManagedMcpCatalogService(sessions, records);

    // 【補足】最新の構成（current）のカタログだけを使い、headers・env・endpoint・internal・credentials
    // といった機密項目を落として表示用フィールドだけを返すことを確認する。
    // current の releaseState が "released"（解放済み。カタログが現在の接続を反映している保証が無い）の間は discovery が
    // すべて "stale" になり、"active" に戻すと保存値（complete/failed/partial）がそのまま出る。
    @Test
    void publishesOnlyDisplayFieldsFromTheLatestConfigurationAndMarksReleasedCatalogsStale() throws Exception {
        ObjectNode old = configuration("old", "active").put("configRevision", 8);
        ObjectNode current = configuration("current", "released");
        when(records.listRecords("tenant", "session", "mcp_configuration")).thenReturn(List.of(old, current));
        when(records.readRecordResource("tenant", "session", current.get("catalogRef"))).thenReturn(JSON.readTree("""
                {"serverId":"server","configRevision":9,"connectionGeneration":7,"catalogRevision":3,
                 "headers":{"Authorization":"secret"},"env":{"TOKEN":"secret"},"endpoint":"https://secret.invalid",
                 "tools":[{"name":"read","description":"Read","inputSchema":{"type":"object"},"internal":"secret"}],
                 "resources":[{"name":"note","uri":"note:1","mimeType":"text/plain","credentials":"secret"}],
                 "prompts":[{"name":"greet","arguments":[{"name":"who","required":true,"internal":"secret"}]}],
                 "discovery":{"tools":"complete","resources":"failed","prompts":"partial"}}
                """));
        assertThat(service.get("tenant", "actor", "session")).isEqualTo(JSON.readTree("""
                {"object":"agent.mcp_catalog","session_id":"session","servers":[{"server_id":"server","server_revision":9,"catalog_revision":3,
                 "tools":[{"name":"read","description":"Read","input_schema":{"type":"object"}}],
                 "resources":[{"name":"note","uri":"note:1","mime_type":"text/plain"}],
                 "prompts":[{"name":"greet","arguments":[{"name":"who","required":true}]}],
                 "discovery":{"tools":"stale","resources":"stale","prompts":"stale"}}]}
                """));
        current.put("releaseState", "active");
        assertThat(service.get("tenant", "actor", "session").at("/servers/0/discovery"))
                .isEqualTo(JSON.readTree("{\"tools\":\"complete\",\"resources\":\"failed\",\"prompts\":\"partial\"}"));
    }

    // 【補足】カタログがまだ公開されていない（catalogRef が null）構成では、空の tools と "stale" を返し、
    // catalog_revision も null にする。「ツールが 0 個で探索完了」と誤解させないため。
    @Test
    void doesNotClaimUnpublishedCatalogsAreComplete() {
        ObjectNode pending = configuration("pending", "active");
        pending.putNull("catalogRef");
        pending.putNull("catalogRevision");
        when(records.listRecords("tenant", "session", "mcp_configuration")).thenReturn(List.of(pending));
        var result = service.get("tenant", "actor", "session");
        assertThat(result.at("/servers/0/tools")).isEmpty();
        assertThat(result.at("/servers/0/discovery/tools").asText()).isEqualTo("stale");
        assertThat(result.at("/servers/0/catalog_revision").isNull()).isTrue();
    }

    // 【補足】記録の並び順に依存せず、configRevision で選ぶことの確認。
    // リビジョン 10（failed）・11（pending）はカタログ未公開なので候補外、残る 9（latest）と 1（oldest）の
    // うち大きい 9 が選ばれる。リストの順序（latest, failed, pending, oldest）は意図的にばらばらにしてある。
    @Test
    void selectsPublishedCatalogByRevisionEvenWhenRowsAreReversed() throws Exception {
        ObjectNode latest = configuration("latest", "active").put("configRevision", 9);
        ObjectNode oldest = configuration("oldest", "active").put("configRevision", 1);
        ObjectNode failed = configuration("failed", "active").put("configRevision", 10);
        failed.putNull("catalogRef");
        failed.putNull("catalogRevision");
        ObjectNode pending = configuration("pending", "active").put("configRevision", 11);
        pending.putNull("catalogRef");
        pending.putNull("catalogRevision");
        when(records.listRecords("tenant", "session", "mcp_configuration"))
                .thenReturn(List.of(latest, failed, pending, oldest));
        when(records.readRecordResource("tenant", "session", latest.get("catalogRef")))
                .thenReturn(JSON.readTree("""
                        {"tools":[{"name":"current","inputSchema":{"type":"object"}}],
                         "resources":[],"prompts":[],
                         "discovery":{"tools":"complete","resources":"complete","prompts":"complete"}}
                        """));
        JsonNode result = service.get("tenant", "actor", "session");
        assertThat(result.at("/servers/0/tools/0/name").asText()).isEqualTo("current");
        assertThat(result.at("/servers/0/catalog_revision").intValue()).isEqualTo(3);
        assertThat(result.at("/servers/0/discovery/tools").asText()).isEqualTo("complete");
    }

    // 【補足】閲覧権限が無い（404）場合は記録ストアに一切触れないこと（権限チェックが先）を確認する。
    @Test
    void authorizesBeforeReadingAnyRecordsOrResources() {
        when(sessions.requireReadableSession("tenant", "actor", "session"))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "The Session was not found."));
        assertThatThrownBy(() -> service.get("tenant", "actor", "session")).isInstanceOf(ManagedAgentException.class);
        verifyNoInteractions(records);
    }

    // 【補足】mcp_configuration 記録（DB に保存された MCP サーバー構成）を模した JSON を作るヘルパー。
    // id は catalogRef.resourceId に入り、どのカタログ本体を読むかの識別子になる。
    private static ObjectNode configuration(String id, String releaseState) {
        ObjectNode record = JSON.createObjectNode().put("serverId", "server").put("releaseState", releaseState)
                .put("serverRevision", 9).put("configRevision", 9).put("catalogRevision", 3);
        record.putObject("catalogRef").put("resourceId", id);
        return record;
    }
}
