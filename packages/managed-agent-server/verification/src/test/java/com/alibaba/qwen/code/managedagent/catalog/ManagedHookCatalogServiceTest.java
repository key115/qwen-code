package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ManagedHookCatalogService（control-plane の catalog パッケージ）の単体テスト。
// このサービスはセッションに登録されたフック（hook: ツール実行前後などに走る処理）の一覧を、
// 公開 API 向けの「カタログ」JSON として返す。
// 依存する ManagedAgentService（セッションの閲覧権限チェック）と JdbcManagedExtensionRecordStore
// （登録記録・リソースの読み出し）は Mockito でモックし、DB なしで変換と権限チェックの順序を確かめる。
class ManagedHookCatalogServiceTest {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final ManagedAgentService sessions = mock(ManagedAgentService.class);
    private final JdbcManagedExtensionRecordStore records = mock(JdbcManagedExtensionRecordStore.class);
    private final ManagedHookCatalogService service = new ManagedHookCatalogService(sessions, records);

    // 【補足】機密情報の漏えい防止テスト。保存されているカタログには prompt・command・headers・env・url・
    // handler など "secret" を含む実装詳細があるが、API の応答には hook_id・event_name・type・matcher
    // など計画に必要なスカラー値だけが snake_case で出ることを確認する。
    // - matcher が文字列でない（オブジェクトの）hook-2 では matcher が省略される。
    // - onceKey は値そのものでなく「once: true/false」（設定の有無）だけに変換される。
    @Test
    void returnsOnlyScalarPlanningFieldsWithoutRecipesOrHandlerImplementations() throws Exception {
        ObjectNode registration = JSON.createObjectNode().put("catalogId", "catalog-1").put("catalogRevision", 2);
        registration.putObject("catalogRef").put("resourceId", "catalog");
        when(records.latestHookRegistration("tenant", "session")).thenReturn(Optional.of(registration));
        when(records.readRecordResource("tenant", "session", registration.get("catalogRef"))).thenReturn(JSON.readTree("""
                {"catalogId":"catalog-1","catalogRevision":2,"definitionDigest":"secret",
                 "hooks":[{"hookId":"hook-1","eventName":"BeforeTool","matcher":"shell","sequential":true,
                   "async":false,"failClosed":true,"onceKey":"secret",
                   "config":{"type":"prompt","prompt":"secret","command":"secret","headers":{"Authorization":"secret"},
                      "env":{"TOKEN":"secret"},"url":"https://secret.invalid","modulePath":"/secret.js"},
                   "handler":{"handlerId":"secret","handlerRevision":1}},
                  {"hookId":"hook-2","eventName":"AfterTool","sequential":false,"async":true,"failClosed":false,
                   "onceKey":null,"config":{"type":"function"},"matcher":{"prompt":"secret"}}]}
                """));
        assertThat(service.get("tenant", "actor", "session")).isEqualTo(JSON.readTree("""
                {"object":"agent.hook_catalog","session_id":"session","catalogs":[{
                  "catalog_id":"catalog-1","catalog_revision":2,"hooks":[
                    {"hook_id":"hook-1","event_name":"BeforeTool","type":"prompt","matcher":"shell",
                     "sequential":true,"async":false,"fail_closed":true,"once":true},
                    {"hook_id":"hook-2","event_name":"AfterTool","type":"function",
                     "sequential":false,"async":true,"fail_closed":false,"once":false}]}]}
                """));
    }

    // 【補足】フック登録がまだ確定していない（記録が無い）セッションでは、エラーにせず空の catalogs を返す。
    @Test
    void returnsAnEmptyCatalogBeforeAnyRegistrationSettles() {
        when(records.latestHookRegistration("tenant", "session")).thenReturn(Optional.empty());
        assertThat(service.get("tenant", "actor", "session").path("catalogs")).isEmpty();
    }

    // 【補足】権限チェックが先に行われることの確認。閲覧できないセッション（404）なら、記録ストアには
    // 一切アクセスしない（verifyNoInteractions）。順序が逆だと、存在しない/他人のセッションの記録を
    // 読んでしまう恐れがある。
    @Test
    void authorizesBeforeReadingRecordsOrResources() {
        when(sessions.requireReadableSession("tenant", "actor", "session"))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "The Session was not found."));
        assertThatThrownBy(() -> service.get("tenant", "actor", "session")).isInstanceOf(ManagedAgentException.class);
        verifyNoInteractions(records);
    }
}
