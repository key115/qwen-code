package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.CreateHarnessSession;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: QwenHostedHarnessConnector（adapters モジュール）の回帰テスト。
// 新規の永続（durable）Session に初めて接続するとき、コネクターが Harness デーモンへ「読み込み（loadSession）」を
// 試さずに、いきなり「作成（createSession）」を送ることを確認する。
// 存在しない Session を先に読み込もうとすると、無駄な往復や誤った失敗（not found）につながるため、その退行を防ぐ。
// 詳細な挙動の網羅テストは同じディレクトリの QwenHostedHarnessConnectorTest.java にある。
class QwenHostedHarnessNewSessionRegressionTest {
    // 【補足】手順:
    // 1. HostedHarnessClient をモックし、loadSession が呼ばれたら AssertionError を投げるようにする（呼ばれてはいけない印）。
    // 2. createSession は Session 参照を返し、その boot ID（Harness プロセスの起動ごとの ID）を capabilities と一致させる。
    // 3. Session ストア（AgentStateStore）は ACTIVE な Session 記録を返すモックにする。
    // 4. 遅延生成される private フィールド client を ReflectionTestUtils でモックに差し替え、createOrLoad を呼ぶ。
    // 5. 返された接続情報の boot ID と、create が 1 回・load が 0 回呼ばれたことを検証する。
    @Test
    void createsNewDurableSessionWithoutFirstLoadingIt() {
        String bootId = "11111111-1111-4111-8111-111111111111";
        String sessionId = "33333333-3333-4333-8333-333333333333";
        HostedHarnessClient client = mock(HostedHarnessClient.class);
        HostedHarnessCapabilities capabilities =
                mock(HostedHarnessCapabilities.class);
        HarnessSessionRef session = mock(HarnessSessionRef.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(bootId);
        when(client.loadSession(any(LoadHarnessSession.class)))
                .thenThrow(new AssertionError("A new durable session must not"
                        + " be loaded before creation"));
        when(client.createSession(any(CreateHarnessSession.class)))
                .thenReturn(session);
        when(session.getHarnessBootId()).thenReturn(bootId);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setToken("token");
        properties.getHarness().setCapabilityDigest("sha256:"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("https://store.example");
        // 【補足】この前後の行で Session ストアを有効化し、接続先 URL と Workspace ID を設定している（コネクター構築に必要な最小限の設定）。
        properties.getSessionStore().setWorkspaceId("workspace-a");
        AgentStateStore sessions = mock(AgentStateStore.class);
        when(sessions.requireSession("tenant-a", sessionId)).thenReturn(
                new SessionRecord("tenant-a", sessionId, "qwen-code", null,
                        "ACTIVE", null, null, 0, 0, 1, 1, null, 1));
        QwenHostedHarnessConnector connector =
                new QwenHostedHarnessConnector(properties, sessions,
                        mock(JdbcWorkspaceExecutionStore.class));
        ReflectionTestUtils.setField(connector, "client", client);

        HarnessConnector.Attachment attachment = connector.createOrLoad(
                "tenant-a", sessionId, false);

        assertThat(attachment.bootId()).isEqualTo(bootId);
        verify(client).createSession(any(CreateHarnessSession.class));
        verify(client, never()).loadSession(any(LoadHarnessSession.class));
    }
}
