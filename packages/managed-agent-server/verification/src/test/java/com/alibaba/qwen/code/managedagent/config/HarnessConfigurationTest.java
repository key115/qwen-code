package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.daemon.CreateHarnessSession;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.ToolResultResourceRef;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionLineage;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedActionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedAgentDefinitionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSshWorkspaceStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.RETURNS_SELF;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: HarnessConfiguration.hostedHarnessConnector()（server の config パッケージ）の単体テスト。
// このメソッドは設定から「Harness（エージェントを実際に動かすプロセス）への接続口」= HarnessConnector を組み立てる
// Spring の @Bean ファクトリー。単体の Harness か、複数台をまとめたプール（pool）かを設定で切り替える。
// 実際の HTTP 通信を避けるため、HostedHarnessClient.builder() という static メソッドを Mockito の mockStatic で
// 差し替え、モックのクライアントを返させている（try-with-resources を抜けると元に戻る）。
// ReflectionTestUtils は private フィールド/メソッドを読む・呼ぶための Spring のテスト用ユーティリティ。
class HarnessConfigurationTest {
    // 【補足】単体 Harness のコネクターで子セッション（親セッションから起動された子エージェント）を作成するとき、
    // 1. セッションのスキル一覧を公開（publishAgentSkills）し、sessionSkillsRef を作成要求に含める
    // 2. 親セッションの child_run 記録 → 起動入力（publicLaunch）→ 拡張機能バンドルとたどり、そのバンドルを
    //    子セッションのワークスペースにコピー公開（publishInheritedExtensionResource）する
    // 3. 作成要求（CreateHarnessSession を JSON 化したもの）の publicChildExtensionAgent に、元の参照と
    //    コピー後の参照（effectiveConfigRef）の両方が入る
    // ことを確認する。
    @Test
    void standaloneConnectorPublishesSkillsAndInheritedExtensions() throws Exception {
        String sessionId = "33333333-3333-4333-8333-333333333333";
        String parentId = "22222222-2222-4222-8222-222222222222";
        String bootId = "11111111-1111-4111-8111-111111111111";
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-harness-token");
        properties.getHarness().setCapabilityDigest("sha256:" + "a".repeat(64));
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("https://store.example");
        properties.getSessionStore().setWorkspaceId("workspace");
        var sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant", sessionId)).thenReturn(new SessionRecord(
                "tenant", sessionId, "qwen-code", null, null, "ACTIVE", null, null,
                0, 0, 0, 1, 1, null, 1, new ContextBinding("tenant", "workspace", 1,
                        "storage", ".", WorkspaceExecutionProfile.CONTEXT_CONFIG_REF, 1),
                "default", "hosted-workspace-shell/1", null, 1));
        when(sessions.findChildLineage("tenant", sessionId))
                .thenReturn(new SessionLineage(parentId, parentId, "child-run", 1));
        var actions = mock(JdbcManagedActionStore.class);
        when(actions.approvalMode("tenant", sessionId)).thenReturn("default");
        var skills = mock(JdbcManagedSessionSkills.class);
        when(skills.snapshot("tenant", sessionId)).thenReturn(List.of());
        var extensions = mock(JdbcManagedExtensionRecordStore.class);
        var resources = mock(JdbcManagedSessionStore.class);
        var json = new ObjectMapper();
        var run = json.readTree("{\"inputRef\":{\"resourceId\":\"launch\"}}");
        var launch = json.readTree("""
                {"publicLaunch":{"version":2,
                  "modelRoute":{"authType":"api-key","endpointDigest":"endpoint","providerPin":"provider"},
                  "extensionAgent":{"bundleRef":{"resourceId":"bundle"}}}}
                """);
        var extensionAgent = launch.path("publicLaunch").path("extensionAgent");
        var bundleRef = extensionAgent.path("bundleRef");
        var bundle = mock(StoredResource.class);
        when(extensions.findRecord("tenant", parentId, "child_run", "child-run")).thenReturn(Optional.of(run));
        when(extensions.readRecordResource("tenant", parentId, run.path("inputRef"))).thenReturn(launch);
        when(extensions.readRecordResource("tenant", parentId, bundleRef)).thenReturn(json.readTree("{\"packages\":[]}"));
        when(extensions.readCommittedResource("tenant", parentId, bundleRef)).thenReturn(bundle);
        when(resources.publishInheritedExtensionResource("tenant", "workspace", sessionId, bundle))
                .thenReturn(new ToolResultResourceRef("copied-bundle", "extension-bundle", 1, 2, "digest"));
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(bootId);
        when(capabilities.getFeatures()).thenReturn(List.of("public-child-agents/1", "approval-selection/1", "session-skills/2"));
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of("hosted-workspace-shell/1"));
        var attached = mock(HarnessSessionRef.class);
        when(attached.getHarnessBootId()).thenReturn(bootId);
        when(attached.getApprovalMode()).thenReturn("default");
        when(client.createSession(any())).thenReturn(attached);
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(client);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            try (var connector = new HarnessConfiguration().hostedHarnessConnector(properties,
                    sessions, mock(JdbcWorkspaceExecutionStore.class), actions, mock(JdbcManagedAgentDefinitionStore.class),
                    resources, mock(JdbcSshWorkspaceStore.class), mock(JdbcHarnessPlacementStore.class), mock(HarnessRequestStore.class), skills, json, extensions, false, false, false)) {
                assertThat(connector.createOrLoad("tenant", sessionId, false).bootId()).isEqualTo(bootId);
                var request = ArgumentCaptor.forClass(CreateHarnessSession.class);
                verify(client).createSession(request.capture());
                Map<String, Object> wire = ReflectionTestUtils.invokeMethod(request.getValue(), "toJson");
                assertThat(wire).containsEntry("sessionId", sessionId).containsKey("sessionSkillsRef");
                assertThat(wire.get("publicChildExtensionAgent")).isEqualTo(Map.of(
                        "extensionAgent", Map.of("bundleRef", Map.of("resourceId", "bundle")),
                        "effectiveConfigRef", Map.of("resourceId", "copied-bundle", "kind", "extension-bundle",
                                "schemaVersion", 1, "byteLength", 2L, "digest", "digest")));
                verify(resources).publishAgentSkills("tenant", "workspace", sessionId, List.of());
                verify(resources).publishInheritedExtensionResource("tenant", "workspace", sessionId, bundle);
            }
        }
    }

    @Test
    void buildsEachPoolMembersConnectorFromTheSingleBaseUrl() throws Exception {
        // The upgrade command judges the single base-url of a pooled Harness:
        // each member's connector is built from it rather than from the
        // member's own endpoint, and the pool drops a member whose connector
        // refuses it, while the server keeps reporting UP.
        // アップグレードコマンドはプール構成の Harness の単一の base-url を評価する。
        // 各メンバーのコネクターはメンバー固有のエンドポイントでなくこの URL から構築され、コネクターが
        // 拒否したメンバーはプールから外れるが、サーバー自体は UP を報告し続ける。
        // 【補足】3 種類の base-url で試し、プールのメンバー h1 が受け入れ可能（accepting）になるかを記録する。
        // 正しい URL だけが 1、前後に空白がある URL と、ホスト名に "_" を含む URL（qwen_harness）は
        // コネクターが拒否して 0 になる（起動自体は失敗しない）。
        Map<String, Integer> accepted = new java.util.LinkedHashMap<>();
        for (String base : new String[] {"http://127.0.0.1:4170",
                " http://127.0.0.1:4170 ", "http://qwen_harness:4170"}) {
            var properties = new ManagedAgentProperties();
            var harness = properties.getHarness();
            harness.setEnabled(true);
            harness.setBaseUrl(base);
            harness.setToken("test-harness-token");
            harness.setCapabilityDigest("sha256:" + "a".repeat(64));
            harness.getPool().setEnabled(true);
            var instance = new ManagedAgentProperties.HarnessInstance();
            instance.setInstanceId("h1");
            instance.setBaseUrl("http://127.0.0.1:4171");
            harness.getPool().getInstances().add(instance);
            properties.getSessionStore().setEnabled(true);
            properties.getSessionStore().setBaseUrl("https://store.example");
            properties.getSessionStore().setWorkspaceId("workspace");
            properties.getSessionStore().setBindingKey("b".repeat(64));
            var client = mock(HostedHarnessClient.class);
            var capabilities = mock(HostedHarnessCapabilities.class);
            when(client.capabilities()).thenReturn(capabilities);
            when(capabilities.getInstanceId()).thenReturn("h1");
            when(capabilities.getBootId()).thenReturn("boot");
            when(capabilities.getFeatures()).thenReturn(
                    List.of("work-pull/1", "harness-pool-owner/1", "harness-instance-lifecycle/1"));
            when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of());
            when(client.readInstance()).thenReturn(Map.of("state", "ACCEPTING"));
            var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
            when(builder.build()).thenReturn(client);
            // A static mock holds on this thread only, so the refresh the
            // pool schedules dials for real and fails; this one runs here.
            // 静的モックが有効なのはこのスレッドだけで、プールがスケジュールする更新は実際に接続して失敗
            // する。こちらの更新はこのスレッドで実行する。
            try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS)) {
                sdk.when(HostedHarnessClient::builder).thenReturn(builder);
                try (var connector = new HarnessConfiguration().hostedHarnessConnector(properties,
                        mock(AgentStateStore.class), mock(JdbcWorkspaceExecutionStore.class),
                        mock(JdbcManagedActionStore.class), mock(JdbcManagedAgentDefinitionStore.class),
                        mock(JdbcManagedSessionStore.class), mock(JdbcSshWorkspaceStore.class),
                        mock(JdbcHarnessPlacementStore.class), mock(HarnessRequestStore.class), mock(JdbcManagedSessionSkills.class),
                        new ObjectMapper(), mock(JdbcManagedExtensionRecordStore.class), true, false, false)) {
                    Object pool = ReflectionTestUtils.getField(connector, "delegate");
                    ReflectionTestUtils.invokeMethod(pool, "refresh");
                    int accepting = ((List<?>) ReflectionTestUtils.getField(pool, "accepting")).size();
                    accepted.put(base, accepting);
                    assertThat(connector.acceptsWorkPullClaims("h1", "boot")).isEqualTo(accepting == 1);
                }
            }
        }
        assertThat(accepted).containsExactly(
                Map.entry("http://127.0.0.1:4170", 1),
                Map.entry(" http://127.0.0.1:4170 ", 0),
                Map.entry("http://qwen_harness:4170", 0));
    }

    // 【補足】work-pull（Harness 側が仕事を取りに来る方式。引数の 1 つ目の true）を有効にしたのに
    // プールが無効なら、起動時に IllegalStateException で止める。メッセージで両方の設定キーを示す。
    @Test
    void refusesWorkPullWithoutAPoolAtStartup() {
        var properties = new ManagedAgentProperties();
        var harness = properties.getHarness();
        harness.setEnabled(true);
        harness.setBaseUrl("http://127.0.0.1:4170");
        // 【補足】ループバックの平文 URL なので、URL 自体は検証を通る（拒否理由はプール設定だけになる）。
        harness.setToken("test-harness-token");
        harness.setCapabilityDigest("sha256:" + "a".repeat(64));
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("https://store.example");
        properties.getSessionStore().setWorkspaceId("workspace");
        properties.getSessionStore().setBindingKey("b".repeat(64));
        assertThatThrownBy(() -> new HarnessConfiguration().hostedHarnessConnector(properties,
                mock(AgentStateStore.class), mock(JdbcWorkspaceExecutionStore.class),
                mock(JdbcManagedActionStore.class), mock(JdbcManagedAgentDefinitionStore.class),
                mock(JdbcManagedSessionStore.class), mock(JdbcSshWorkspaceStore.class),
                mock(JdbcHarnessPlacementStore.class), mock(HarnessRequestStore.class), mock(JdbcManagedSessionSkills.class),
                new ObjectMapper(), mock(JdbcManagedExtensionRecordStore.class), true, false, false))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("harness-pull.enabled")
                .hasMessageContaining("harness.pool.enabled");
    }

    // 【補足】プールのメンバー発見方式（discovery）は現状 static（設定ファイルに列挙）だけをサポートする。
    // kubernetes など未対応の方式を指定したら、黙って無視せず起動時に拒否する。
    @Test
    void refusesNonStaticPoolDiscoveryAtStartup() {
        var properties = new ManagedAgentProperties();
        var harness = properties.getHarness();
        harness.setEnabled(true);
        harness.setBaseUrl("http://127.0.0.1:4170");
        // 【補足】URL は有効な値にしておき、discovery の設定だけが拒否理由になるようにしている。
        harness.setToken("test-harness-token");
        harness.setCapabilityDigest("sha256:" + "a".repeat(64));
        harness.getPool().setEnabled(true);
        harness.getPool().setDiscovery("kubernetes");
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("https://store.example");
        properties.getSessionStore().setWorkspaceId("workspace");
        properties.getSessionStore().setBindingKey("b".repeat(64));
        assertThatThrownBy(() -> new HarnessConfiguration().hostedHarnessConnector(properties,
                mock(AgentStateStore.class), mock(JdbcWorkspaceExecutionStore.class),
                mock(JdbcManagedActionStore.class), mock(JdbcManagedAgentDefinitionStore.class),
                mock(JdbcManagedSessionStore.class), mock(JdbcSshWorkspaceStore.class),
                mock(JdbcHarnessPlacementStore.class), mock(HarnessRequestStore.class), mock(JdbcManagedSessionSkills.class),
                new ObjectMapper(), mock(JdbcManagedExtensionRecordStore.class), false, false, false))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Harness pool discovery must be static");
    }
}
