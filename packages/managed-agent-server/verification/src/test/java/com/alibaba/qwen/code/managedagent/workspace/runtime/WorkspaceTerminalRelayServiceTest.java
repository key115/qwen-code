package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.time.Instant;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * The relay admits only a terminal-capable READY binding behind the terminal
 * opt-in; every other state fails closed and never falls back.
 *
 * 端末機能が明示的に有効な場合にのみ、リレーは端末対応の READY バインディングを受け付ける。
 * それ以外の状態は安全側で拒否し、代替先を使わない。
 */
// 【補足】このファイルの役割: WorkspaceTerminalRelayService（Web ターミナルの接続を、セッションに紐づく
// ランタイムへ中継するサービス）の受け入れ判定（admit）をモックで検証する単体テスト。
// 受け入れ条件: (1) 設定 webTerminal（opt-in）が有効、(2) 最新の束縛が端末対応ダイジェスト
// （TERMINAL_CAPABILITY_DIGEST）、(3) 状態が READY かつドレイン（drain＝停止準備）要求なし。
// どれかが欠けたら ManagedAgentException（主に 409）で拒否し、別の束縛へフォールバックしない（fail closed）。
// - admit(): HTTP 側の最初の受け入れ。セッション権限チェック（sessions.admitTerminalSession）も行う。
// - terminalBinding(): WebSocket アップグレード時の再確認。セッション権限は再確認せず束縛だけ読み直す。
class WorkspaceTerminalRelayServiceTest {
    private static final String TENANT = "terminal-tenant";
    private static final String ACTOR = "actor-a";
    private static final String SESSION = "session-a";
    private static final String WS = "ws-a";

    private ManagedAgentService sessions;
    private RuntimeBrokerOperations broker;
    private ManagedAgentSettings.RuntimeBroker brokerSettings;
    private WorkspaceTerminalRelayService relay;

    @BeforeEach
    void setUp() {
        sessions = mock(ManagedAgentService.class);
        broker = mock(RuntimeBrokerOperations.class);
        ManagedAgentSettings settings = mock(ManagedAgentSettings.class);
        brokerSettings = mock(ManagedAgentSettings.RuntimeBroker.class);
        when(settings.getRuntimeBroker()).thenReturn(brokerSettings);
        when(brokerSettings.isWebTerminal()).thenReturn(true);
        when(sessions.admitTerminalSession(anyString(), anyString(), anyString()))
                .thenReturn(null);
        relay = new WorkspaceTerminalRelayService(sessions, broker, settings);
    }

    // 【補足】指定したダイジェスト・状態・ドレイン要求でランタイム束縛のテスト用レコードを作るヘルパー。
    private static RuntimeBindingRecord binding(String digest,
            RuntimeBindingRecord.State state, boolean drainRequested) {
        RuntimeScope scope = new RuntimeScope(TENANT, WS, "1", "/ws", digest,
                "session");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope,
                "iso", "static", null);
        RuntimeLease lease = new RuntimeLease("runtime-1",
                URI.create("http://127.0.0.1:43190"), "token", "lease-1", 7);
        return new RuntimeBindingRecord("binding-1", request, 1, state, lease,
                drainRequested, null, null, 0, 1, Instant.now(), Instant.now());
    }

    // 【補足】正常系: 条件をすべて満たす束縛がそのまま返る。
    @Test
    void admitsATerminalCapableReadyBinding() {
        RuntimeBindingRecord ready = binding(
                WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST,
                RuntimeBindingRecord.State.READY, false);
        when(broker.findLatestBindingByHarnessSession(TENANT, SESSION))
                .thenReturn(ready);
        assertThat(relay.admit(TENANT, ACTOR, SESSION)).isSameAs(ready);
    }

    @Test
    void optInOffRefuses() {
        when(brokerSettings.isWebTerminal()).thenReturn(false);
        // A terminal-capable READY binding is present, so only the opt-in guard
        // can refuse: without this stub the missing-binding refusal would mask
        // a deleted opt-in check and the test could never go red.
        // 端末対応の READY バインディングを用意し、明示的な有効化の検査だけが拒否できるようにする。
        // このスタブがなければバインディング不在の拒否が有効化検査の欠落を隠し、テストが失敗しなくなる。
        when(broker.findLatestBindingByHarnessSession(TENANT, SESSION))
                .thenReturn(binding(
                        WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST,
                        RuntimeBindingRecord.State.READY, false));
        assertThatThrownBy(() -> relay.admit(TENANT, ACTOR, SESSION))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(409));
    }

    // 【補足】アップグレード時は束縛を読み直すだけで、セッションサービスには触れない（verifyNoInteractions）。
    @Test
    void upgradeReReadsTheBindingWithoutSessionAdmission() {
        RuntimeBindingRecord ready = binding(
                WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST,
                RuntimeBindingRecord.State.READY, false);
        when(broker.findLatestBindingByHarnessSession(TENANT, SESSION))
                .thenReturn(ready);
        assertThat(relay.terminalBinding(TENANT, SESSION)).isSameAs(ready);
        verifyNoInteractions(sessions);
    }

    // 【補足】admit 後に opt-in が無効化された場合、アップグレード時点でも拒否される。
    @Test
    void upgradeRefusesOnceTheOptInIsOff() {
        when(brokerSettings.isWebTerminal()).thenReturn(false);
        when(broker.findLatestBindingByHarnessSession(TENANT, SESSION))
                .thenReturn(binding(
                        WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST,
                        RuntimeBindingRecord.State.READY, false));
        assertThatThrownBy(() -> relay.terminalBinding(TENANT, SESSION))
                .isInstanceOfSatisfying(ManagedAgentException.class,
                        error -> assertThat(error.getStatus()).isEqualTo(409));
    }

    // 【補足】端末非対応（計測用ダイジェスト）の束縛では拒否する。
    @Test
    void nonTerminalDigestRefuses() {
        when(broker.findLatestBindingByHarnessSession(TENANT, SESSION))
                .thenReturn(binding(
                        WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST,
                        RuntimeBindingRecord.State.READY, false));
        assertThatThrownBy(() -> relay.admit(TENANT, ACTOR, SESSION))
                .isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】READY でもドレイン要求ありなら拒否、状態 DRAINING も拒否。
    @Test
    void drainingOrNonReadyRefuses() {
        when(broker.findLatestBindingByHarnessSession(TENANT, SESSION))
                .thenReturn(binding(
                        WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST,
                        RuntimeBindingRecord.State.READY, true));
        assertThatThrownBy(() -> relay.admit(TENANT, ACTOR, SESSION))
                .isInstanceOf(ManagedAgentException.class);
        when(broker.findLatestBindingByHarnessSession(TENANT, SESSION))
                .thenReturn(binding(
                        WorkspaceExecutionProfile.TERMINAL_CAPABILITY_DIGEST,
                        RuntimeBindingRecord.State.DRAINING, false));
        assertThatThrownBy(() -> relay.admit(TENANT, ACTOR, SESSION))
                .isInstanceOf(ManagedAgentException.class);
    }

    // 【補足】束縛が見つからない（null）場合も拒否。
    @Test
    void missingBindingRefuses() {
        when(broker.findLatestBindingByHarnessSession(TENANT, SESSION))
                .thenReturn(null);
        assertThatThrownBy(() -> relay.admit(TENANT, ACTOR, SESSION))
                .isInstanceOf(ManagedAgentException.class);
    }
}
