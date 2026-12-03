package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.DaemonTransportException;
import com.alibaba.qwen.code.daemon.HostedHarnessCapabilities;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcHarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore;
import com.alibaba.qwen.code.managedagent.repository.HarnessPlacementStore.Placement;
import com.alibaba.qwen.code.managedagent.repository.HarnessRequestStore;
import com.fasterxml.jackson.databind.node.JsonNodeFactory;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Supplier;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.RETURNS_SELF;
import static org.mockito.Mockito.atLeastOnce;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: HarnessPoolConnector（adapters モジュール）の単体テスト。
// HarnessPoolConnector は、複数の Hosted Harness ワーカープロセス（エージェントを実際に動かすプロセス群＝プール）の前に立ち、
// セッションごとの呼び出しを「そのセッションを担当するワーカー」へ振り分ける（スティッキールーティング）コネクター。
// 主な用語:
//   - Placement（配置）: セッションの担当ワーカー（instanceId + bootId）・世代番号（epoch）・状態
//     （ACTIVE / QUIESCING＝退避中 / RELEASED＝解放済み）を表す DB 上のレコード。HarnessPlacementStore が管理
//   - assign: 新規セッションに配置を作る / takeover: 期待値比較（CAS）で別ワーカーへ配置を移し epoch を上げる
//   - フェンス（fence）: epoch と writer token で、古い担当者からの書き込みを拒否する仕組み
//   - ドレイン（drain）: ワーカーを停止前に退避状態（QUIESCING → DRAINED）にし、新規受付を止めること
//   - refresh(): ディスカバリー（HarnessDiscovery）からメンバー一覧を取り直し、機能（feature）をネゴシエーションし、
//     期限切れの退避配置を回収する「リーパー（reaper）」を走らせる定期処理
//   - work pull: ワーカー側が作業をポーリングで取りに来る方式。そのワーカー（holder / poller）にはアドレスで直接繋がず、
//     ポーリングのリクエストチャネル（HarnessRequestChannel）経由で呼び出す
// テストでは、各メンバー用のコネクター（leaf = QwenHostedHarnessConnector）と SDK クライアント（HostedHarnessClient）を
// モックにし、「どのメンバーに・どの配置（epoch）で呼び出しが届いたか」を ArgumentCaptor で検証する。
class HarnessPoolConnectorTest {
    private static final String DIGEST = "sha256:" + "a".repeat(64);

    // 【補足】担当ワーカー a への呼び出し中に「接続（attachment）が失われた」場合、配置を読み直して新しい担当 b（epoch 2）へ
    // 再送し、その呼び出しに「受付の回復中（recoveringAdmission=true）」の印を付けることを検証する。
    // a の呼び出し内で current を fresh に差し替え、別のコントロールプレーンが配置を移した状況を再現している。
    @Test
    void vanishedAdmissionReselectsPlacementAndPassesAFreshRecoveryCall() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var first = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var fresh = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
        var current = new AtomicReference<>(first);
        when(placements.get("tenant", "session")).thenAnswer(call -> current.get());
        var body = Map.<String, Object>of("kind", "submit_input");
        when(leafA.runChannelOperation("tenant", "session", body)).thenAnswer(call -> {
            current.set(fresh);
            throw new HarnessAttachmentLostFailure(null);
        });
        when(leafB.runChannelOperation("tenant", "session", body)).thenReturn(Map.of("accepted", true));
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            assertThat(pool.runChannelOperation("tenant", "session", body)).containsEntry("accepted", true);
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafB).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().placement().getPlacementEpoch()).isEqualTo(2);
            assertThat(routed.getValue().placement().getInstanceId()).isEqualTo("b");
            assertThat(routed.getValue().recoveringAdmission()).isTrue();
            verify(leafA).runChannelOperation("tenant", "session", body);
            verify(leafB).runChannelOperation("tenant", "session", body);
        }
    }

    // 【補足】公開子エージェント（public child agents）機能の可否は、refresh() でネゴシエーションした機能トークン
    // （public-child-agents/1）に従う。refresh 前はネゴシエーション結果がないので常に false。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void publicChildAgentsUseTheNegotiatedPoolCapability(boolean supported) {
        // D5′: a pooled worker that advertises the feature admits children.
        // D5′。プール内のワーカーがこの機能を公開していれば、子の受付を許す。
        var features = new java.util.ArrayList<>(List.of(
                "harness-pool-owner/1", "harness-instance-lifecycle/1", "approval-selection/1"));
        if (supported) {
            features.add("public-child-agents/1");
        }
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.capabilities().getFeatures()).thenReturn(features);
        when(clientA.capabilities().getLifecycleV2Profiles())
                .thenReturn(List.of("hosted-workspace-shell/1"));
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            assertThat(pool.supportsPublicChildAgents()).isFalse();
            pool.refresh();
            assertThat(pool.supportsPublicChildAgents()).isEqualTo(supported);
        }
    }

    // 【補足】public-child-agents/1 を公開していても、前提となる approval-selection/1 と
    // Shell のライフサイクル v2 プロファイル（hosted-workspace-shell/1）の両方が揃わなければ無効と判定されることを検証する。
    @Test
    void publicChildAgentsRequireApprovalSelectionAndShellLifecycleV2() {
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.capabilities().getFeatures()).thenReturn(
                List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "public-child-agents/1"));
        when(clientA.capabilities().getLifecycleV2Profiles())
                .thenReturn(List.of("hosted-workspace-shell/1"));
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            pool.refresh();
            // The token builds on approval-selection/1.
            // この機能トークンは approval-selection/1 を前提とする。
            assertThat(pool.supportsPublicChildAgents()).isFalse();
        }
        when(clientA.capabilities().getFeatures()).thenReturn(
                List.of("harness-pool-owner/1", "harness-instance-lifecycle/1",
                        "public-child-agents/1", "approval-selection/1"));
        when(clientA.capabilities().getLifecycleV2Profiles()).thenReturn(List.of());
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            pool.refresh();
            // Without the negotiated Shell v2 profile the lifecycle gate refuses.
            // Shell v2 のプロファイルをネゴシエーションできていなければ、ライフサイクルの検査は拒否する。
            assertThat(pool.supportsPublicChildAgents()).isFalse();
        }
    }

    // 【補足】files ツールプロファイルのライフサイクル対応可否の判定表（filesLifecycleV2Cases）:
    //   - files と shell の v2 プロファイルあり + workspace files 有効 → 対応
    //   - v2 プロファイルなし → 非対応 / workspace files 設定が無効 → 非対応
    @ParameterizedTest
    @MethodSource("filesLifecycleV2Cases")
    void filesLifecycleRidesTheNegotiatedV2ProfilesAndTheAvailabilityGate(
            List<String> profiles, boolean filesEnabled, boolean supported) {
        // D3: ordinary files settles on the negotiated lifecycle v2 profiles,
        // not the saved v1 protocol. Reverting the files arm to
        // contract.lifecycle()==1 or dropping the isWorkspaceFilesAvailable()
        // conjunct reds these cases.
        // D3。通常の files の確定には、保存済みの v1 プロトコルでなく、ネゴシエーション済みの
        // ライフサイクル v2 プロファイルを使う。files 分岐を contract.lifecycle()==1 に戻した場合や、
        // isWorkspaceFilesAvailable() の条件を外した場合は、これらのテストが失敗する。
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.capabilities().getLifecycleV2Profiles()).thenReturn(profiles);
        var settings = settings();
        settings.getHarness().setWorkspaceFilesEnabled(filesEnabled);
        try (var pool = new HarnessPoolConnector(settings, placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.FILES)).isFalse();
            pool.refresh();
            assertThat(pool.supportsLifecycle(WorkspaceToolProfiles.FILES)).isEqualTo(supported);
            assertThat(pool.supportsLifecycle()).isEqualTo(supported);
        }
    }

    private static Stream<Arguments> filesLifecycleV2Cases() {
        return Stream.of(
                Arguments.of(List.of("hosted-workspace-files/1", "hosted-workspace-shell/1"), true, true),
                Arguments.of(List.of(), true, false),
                Arguments.of(List.of("hosted-workspace-files/1"), false, false));
    }

    // 【補足】個人メモリ（session-memory/1）機能も、refresh 後のネゴシエーション結果に従うことを確認する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void personalMemoryUsesTheNegotiatedPoolCapability(boolean supported) {
        var features = new java.util.ArrayList<>(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1"));
        if (supported) {
            features.add("session-memory/1");
        }
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var clientA = client("a");
        var clientB = client("b");
        when(clientA.capabilities().getFeatures()).thenReturn(features);
        when(clientB.capabilities().getFeatures()).thenReturn(features);
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true), ignored -> leaf(), null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            assertThat(pool.supportsPersonalMemory()).isFalse();
            pool.refresh();
            assertThat(pool.supportsPersonalMemory()).isEqualTo(supported);
        }
    }

    // 【補足】セッション指定の client files 対応判定は、プール全体の機能判定ではなく到達可能なメンバーの
    // セッション別判定（leafA.supportsClientFiles(session)）をそのまま返すことを検証する。
    @Test
    void sessionAwareClientFilesDelegatesToAReachableMember() {
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.capabilities().getFeatures()).thenReturn(
                List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "client-files/1"));
        var leafA = leaf();
        var session = new SessionRecord("tenant", "session", "qwen-code", "title", "ACTIVE",
                null, null, 0, 0, 1, 1, null, 1);
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leafA, null, null,
                ignored -> clientA)) {
            // No negotiated contract yet: the feature gate refuses before any
            // member is consulted.
            // 契約はまだネゴシエーションされていない。どのメンバーにも問い合わせる前に機能検査で拒否する。
            assertThat(pool.supportsClientFiles(session)).isFalse();
            pool.refresh();
            // The pool answers with the reachable member's session-aware verdict
            // (not the parameterless capability), so a foregroundOnly refusal on
            // the member is not masked by the pool.
            // プールは到達可能なメンバーのセッション別の判定を返す。引数なしの機能判定は使わないので、
            // メンバーが foregroundOnly として拒否した結果はプールに隠れない。
            when(leafA.supportsClientFiles(session)).thenReturn(false);
            assertThat(pool.supportsClientFiles(session)).isFalse();
            when(leafA.supportsClientFiles(session)).thenReturn(true);
            assertThat(pool.supportsClientFiles(session)).isTrue();
            verify(leafA, times(2)).supportsClientFiles(session);
        }
    }

    // 【補足】拡張適用（applyExtensions）と継続（continueExtensionOperation）は、保存済み配置の担当 b にだけ送られ、
    // 新規割り当て（assign）や引き継ぎ（takeover）を起こさないことを検証する。拡張の適用状態は担当ワーカーに紐づくため。
    @Test
    void extensionCommandsKeepTheSavedOwnerAndNegotiatedCapability() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var features = List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "session-extension-packages/1");
        when(clientA.capabilities().getFeatures()).thenReturn(features);
        when(clientB.capabilities().getFeatures()).thenReturn(features);
        String ownerBoot = clientB.capabilities().getBootId();
        when(placements.get("tenant", "held")).thenReturn(new Placement("tenant", "held", "workspace", "b",
                ownerBoot, 2, "ACTIVE"));
        Map<String, Object> command = Map.of("operationId", "original");
        Map<String, Object> result = Map.of("phase", "active");
        when(leafB.applyExtensions("tenant", "held", command)).thenReturn(result);
        when(leafB.continueExtensionOperation("tenant", "held", "original", true)).thenReturn(result);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            assertThat(pool.supportsSessionExtensions()).isFalse();
            pool.refresh();
            assertThat(pool.supportsSessionExtensions()).isTrue();
            assertThat(pool.applyExtensions("tenant", "held", command)).isEqualTo(result);
            assertThat(pool.continueExtensionOperation("tenant", "held", "original", true)).isEqualTo(result);
            verify(leafA, never()).applyExtensions(anyString(), anyString(), any());
            verify(leafA, never()).continueExtensionOperation(anyString(), anyString(), anyString(), eq(true));
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
        }
    }

    // 【補足】2 つの観点を検証する:
    //   1. 観測系の呼び出し（inspectRecovery / cachedRecoveryAttachment）は配置が無くても新規作成しない（読むだけで副作用なし）
    //   2. createOrLoad で一度 a に割り当てたら、submit・cancel・各種 operation など全ての動詞が同じ a に届き、
    //      b への振り替えや takeover は起きない（スティッキールーティング）
    @Test
    void everyVerbKeepsItsPlacementAndObservationNeverCreatesOne() {
        var settings = settings();
        var placements = placementStore();
        var saved = new AtomicReference<Placement>();
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        when(placements.assign(eq("tenant"), eq("session"), anyString(), anyString())).thenAnswer(call -> {
            var placement = new Placement("tenant", "session", "workspace", call.getArgument(2), call.getArgument(3), 1, "ACTIVE");
            saved.set(placement);
            return placement;
        });
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        HarnessDiscovery discovery = () -> new HarnessDiscovery.Snapshot(List.of(a, b), true);
        try (var pool = new HarnessPoolConnector(settings, placements, discovery,
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            assertThat(pool.inspectRecovery("tenant", "session", "prompt")).isNull();
            assertThat(pool.cachedRecoveryAttachment("tenant", "session")).isNull();
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            pool.createOrLoad("tenant", "session", false);
            pool.submit("tenant", "session", "prompt", List.of(), DIGEST);
            pool.cancelOriginalTurn("tenant", "session", "prompt");
            pool.runAutomationOperation("tenant", "session", Map.of("kind", "fire_run"));
            pool.runMessageOperation("tenant", "session", Map.of("kind", "receive"));
            pool.runChannelOperation("tenant", "session", Map.of("kind", "submit_input"));
            pool.runChildOperation("tenant", "session", Map.of("kind", "dispatch"));
            pool.readContextCompression("tenant", "session", "operation");
            verify(leafA).createOrLoad("tenant", "session", false);
            verify(leafA).submit("tenant", "session", "prompt", List.of(), DIGEST);
            verify(leafA).cancelOriginalTurn("tenant", "session", "prompt");
            verify(leafA).runAutomationOperation("tenant", "session", Map.of("kind", "fire_run"));
            verify(leafA).runMessageOperation("tenant", "session", Map.of("kind", "receive"));
            verify(leafA).runChannelOperation("tenant", "session", Map.of("kind", "submit_input"));
            verify(leafA).runChildOperation("tenant", "session", Map.of("kind", "dispatch"));
            verify(leafA).readContextCompression("tenant", "session", "operation");
            verify(leafB, never()).createOrLoad(anyString(), anyString(), eq(false));
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
        }
    }

    // 【補足】未接続セッションの回復状態の調査は、現在の担当（b、epoch 1）だけに問い合わせる。
    // 調査中に配置が a（epoch 2）へ変わった場合は、古い結果を返さず「No compatible Harness owner」で失敗させる。
    // 配置がなければ null を返し、新規割り当ても takeover もしない。
    @Test
    void unattachedRecoveryReadsOnlyTheActiveOwnerAndRejectsAChangedPlacement() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var session = new SessionRecord("tenant", "session", "qwen-code", null, "ACTIVE",
                null, null, 0, 0, 1, 1, null, 1);
        var original = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 1, "ACTIVE");
        var successor = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 2, "ACTIVE");
        var saved = new AtomicReference<Placement>();
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            assertThat(pool.inspectUnattachedRecovery(session, "prompt")).isNull();
            saved.set(original);
            when(leafB.inspectUnattachedRecovery(session, "prompt")).thenAnswer(call -> {
                saved.set(successor);
                return null;
            });
            assertThatThrownBy(() -> pool.inspectUnattachedRecovery(session, "prompt"))
                    .hasMessageContaining("No compatible Harness owner");
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafB).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().placement().getPlacementEpoch()).isEqualTo(original.epoch());
            verify(leafB).inspectUnattachedRecovery(session, "prompt");
            verify(leafA, never()).inspectUnattachedRecovery(any(), anyString());
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
        }
    }

    // 【補足】ディスカバリー結果が不確か（Snapshot の第 2 引数 false）になったら、新規セッションの配置は止めるが、
    // 既に配置済みのセッション（held）はキャッシュ済みの担当 a へ引き続き呼び出せることを検証する。
    // 不確かな情報で新規配置すると、実は存在しないワーカーに割り当ててしまう恐れがあるため。
    @Test
    void discoveryUncertaintyPausesPlacementWhileOriginalCachedOwnerRemainsUsable() {
        var placements = placementStore();
        var endpoint = endpoint("a", 4101);
        var leaf = leaf();
        var client = client("a");
        var snapshot = new AtomicReference<>(new HarnessDiscovery.Snapshot(List.of(endpoint), true));
        String boot = client.capabilities().getBootId();
        when(placements.get("tenant", "held")).thenReturn(new Placement("tenant", "held", "workspace", "a", boot, 2, "ACTIVE"));
        try (var pool = new HarnessPoolConnector(settings(), placements, snapshot::get, ignored -> leaf,
                null, null, ignored -> client)) {
            pool.refresh();
            snapshot.set(new HarnessDiscovery.Snapshot(List.of(endpoint), false));
            pool.refresh();
            pool.cancel("tenant", "held");
            verify(leaf).cancel("tenant", "held");
            assertThatThrownBy(() -> pool.createOrLoad("tenant", "new", false))
                    .hasMessageContaining("No compatible Harness owner");
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        }
    }

    // 【補足】refresh 時のリーパーが、いなくなったワーカー a の期限切れ退避配置（QUIESCING）を b へ takeover で回収すること、
    // ただし回収時にはワーカーとの接続（createOrLoad）は開かず、実際の利用時に初めて開くことを検証する。
    @Test
    void refreshReapsDepartedPlacementWithoutOpeningAnAttachment() {
        var placements = placementStore();
        var b = endpoint("b", 4102);
        var leafB = leaf();
        var clientB = client("b");
        var expected = new Placement("tenant", "session", "workspace", "a", "old-boot", 3, "QUIESCING");
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 4, "ACTIVE");
        when(placements.findExpiredSuspensions(Set.of("b"), 32)).thenReturn(List.of(expected));
        when(placements.takeover("tenant", "session", expected, "b", successor.bootId())).thenReturn(successor);
        when(placements.get("tenant", "session")).thenReturn(successor);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(b), true), ignored -> leafB, null, null,
                ignored -> clientB)) {
            pool.refresh();
            verify(placements).takeover("tenant", "session", expected, "b", successor.bootId());
            verify(leafB, never()).createOrLoad(anyString(), anyString(), eq(true));

            pool.createOrLoad("tenant", "session", true);
            verify(leafB).createOrLoad("tenant", "session", true);
        }
    }

    // 【補足】a が一時的に応答しない（readInstance が失敗）場合、a はリーパーの検索対象（生存中として除外する集合）に入らず、
    // DB 側の期限切れの証拠（findExpiredSuspensions の結果）があるときだけ b へ引き継がれることを確認する。
    @Test
    void knownUnreachableOwnerIsOfferedOnlyWithTheStoreProof() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var expected = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
        when(clientA.readInstance()).thenThrow(new RuntimeException("temporary outage"));
        when(placements.findExpiredSuspensions(Set.of("b"), 32)).thenReturn(List.of(expected));
        when(placements.takeover("tenant", "session", expected, "b", successor.bootId())).thenReturn(successor);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            verify(placements).findExpiredSuspensions(Set.of("b"), 32);
            verify(placements).takeover("tenant", "session", expected, "b", successor.bootId());
        }
    }

    // 【補足】健全なメンバー（a, b）は findExpiredSuspensions に渡され、期限切れ候補がなければ takeover は起きない。
    @Test
    void healthyConfiguredOwnerStaysExcludedFromTheReaper() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            verify(placements).findExpiredSuspensions(Set.of("a", "b"), 32);
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
        }
    }

    // 【補足】ディスカバリーが不確かな間はリーパーを動かさない（生きているワーカーの配置を誤って奪わないため）。
    @Test
    void uncertainDiscoveryDoesNotInvokeTheReaper() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), false), ignored -> leaf(), null, null,
                ignored -> client("a"))) {
            pool.refresh();
            verify(placements, never()).findExpiredSuspensions(any(), eq(32));
        }
    }

    // 【補足】受付可能な（ACCEPTING の）引き継ぎ先がいなければ、リーパーは何もしない。
    @Test
    void noAcceptingSuccessorSkipsTheReaper() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.readInstance()).thenReturn(Map.of("state", "QUIESCING"));
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            pool.refresh();
            verify(placements, never()).findExpiredSuspensions(any(), eq(32));
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
        }
    }

    // 【補足】a が「退避中（hosted_harness_quiescing）」で createOrLoad を拒否し、その後 refresh で a の QUIESCING / DRAINED を観測したら、
    // 配置を DB の takeover で b（epoch 2）へ移すことを検証する。
    // 以降の 6 回の呼び出しはすべて b に届き、その writer token が WriterCredentialPolicy の配置検証を通る（正しいフェンス情報）。
    // assign（新規割り当て）ではなく takeover を使う＝既存の配置の世代を引き継ぐ点が重要。
    @ParameterizedTest
    @ValueSource(strings = {"QUIESCING", "DRAINED"})
    void observedDrainMovesANeverAcquiredPlacementThroughTheStore(String state) {
        var settings = settings();
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var first = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
        var saved = new AtomicReference<>(first);
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        when(placements.hasUnreleasedOwnership(first.instanceId(), first.bootId())).thenReturn(true);
        when(placements.takeover("tenant", "session", first, "b", successor.bootId())).thenAnswer(call -> {
            saved.set(successor);
            return successor;
        });
        var quiescing = mock(DaemonHttpException.class);
        when(quiescing.getStatusCode()).thenReturn(409);
        when(quiescing.getErrorCode()).thenReturn("hosted_harness_quiescing");
        when(leafA.createOrLoad("tenant", "session", false)).thenThrow(quiescing);
        try (var pool = new HarnessPoolConnector(settings, placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            assertThatThrownBy(() -> pool.createOrLoad("tenant", "session", false)).isSameAs(quiescing);
            when(clientA.readInstance()).thenReturn(Map.of("state", state));
            pool.refresh();
            for (int retry = 0; retry < 6; retry++) {
                pool.createOrLoad("tenant", "session", false);
            }
            assertThat(saved.get()).isEqualTo(successor);
            verify(placements).takeover("tenant", "session", first, "b", successor.bootId());
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            verify(leafA).createOrLoad("tenant", "session", false);
            verify(leafB, times(6)).createOrLoad("tenant", "session", false);
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafB, times(6)).withPlacement(routed.capture(), any());
            assertThat(routed.getAllValues()).allSatisfy(call -> {
                assertThat(call.placement().getInstanceId()).isEqualTo("b");
                assertThat(call.placement().getBootId()).isEqualTo(successor.bootId());
                assertThat(call.placement().getPlacementEpoch()).isEqualTo(2);
                new WriterCredentialPolicy(settings).requirePlacement("tenant", "workspace", "session",
                        "b", successor.bootId(), 2, call.writerToken());
            });
        }
    }

    // 【補足】drainInstance で明示的に a をドレインしたら、次の refresh を待たずに a は配置対象外となり、
    // 直後の createOrLoad は b への takeover で処理される。
    @Test
    void explicitDrainChangesPlacementEligibilityBeforeTheNextRefresh() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var first = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
        when(placements.get("tenant", "session")).thenReturn(first);
        when(placements.takeover("tenant", "session", first, "b", successor.bootId())).thenReturn(successor);
        String operation = UUID.randomUUID().toString();
        when(clientA.drainInstance(operation)).thenReturn(Map.of("state", "DRAINED"));
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            pool.drainInstance("a", operation);
            pool.createOrLoad("tenant", "session", false);
            verify(placements).takeover("tenant", "session", first, "b", successor.bootId());
            verify(leafA, never()).createOrLoad(anyString(), anyString(), eq(false));
            verify(leafB).createOrLoad("tenant", "session", false);
        }
    }

    @ParameterizedTest
    @CsvSource({"ACTIVE,true,harness_owner_still_live,true", "ACTIVE,true,harness_placement_changed,false",
            "QUIESCING,true,harness_owner_still_live,false", "ACTIVE,false,harness_owner_still_live,false"})
    // 【補足】ドレイン中でも、到達可能・配置 ACTIVE・かつ takeover が「担当はまだ生存中（harness_owner_still_live）」で
    // 拒否された場合だけ、元の担当 a が完了系の呼び出し（stream / resolveAction / cancel）を引き続き受け持つ。
    // それ以外（配置変更・QUIESCING・到達不能）は takeover の拒否エラーをそのまま返し、b にも a にも送らない。
    // 実行中のターンを途中で別ワーカーに移すと、イベントストリームや承認待ちが壊れるための保護。
    void onlyAReachableActiveLiveOwnerKeepsItsCompletionCallsDuringDrain(
            String state, boolean reachable, String code, boolean keepsOwner) {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var owner = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, state);
        when(placements.get("tenant", "session")).thenReturn(owner);
        when(placements.hasUnreleasedOwnership(owner.instanceId(), owner.bootId())).thenReturn(true);
        var refusal = new ManagedAgentException(409, code, "Writer fence refused takeover");
        when(placements.takeover("tenant", "session", owner, "b", clientB.capabilities().getBootId())).thenThrow(refusal);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a, b), true),
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            if (reachable) {
                when(clientA.readInstance()).thenReturn(Map.of("state", "QUIESCING"));
            } else {
                when(clientA.readInstance()).thenThrow(mock(DaemonTransportException.class));
            }
            pool.refresh();
            if (keepsOwner) {
                var response = JsonNodeFactory.instance.objectNode();
                pool.stream("tenant", "session", 0, "cursor");
                pool.resolveAction("tenant", "session", "action", response);
                pool.cancel("tenant", "session");
                verify(leafA).stream("tenant", "session", 0, "cursor");
                verify(leafA).resolveAction("tenant", "session", "action", response);
                verify(leafA).cancel("tenant", "session");
                var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
                verify(leafA, times(3)).withPlacement(routed.capture(), any());
                assertThat(routed.getAllValues()).allSatisfy(call -> {
                    assertThat(call.placement().getInstanceId()).isEqualTo("a");
                    assertThat(call.placement().getBootId()).isEqualTo(owner.bootId());
                    assertThat(call.placement().getPlacementEpoch()).isEqualTo(owner.epoch());
                });
            } else {
                assertThatThrownBy(() -> pool.stream("tenant", "session", 0, "cursor")).isSameAs(refusal);
                verify(leafA, never()).stream(anyString(), anyString(), eq(0L), anyString());
            }
            verify(leafB, never()).stream(anyString(), anyString(), eq(0L), anyString());
            verify(leafB, never()).resolveAction(anyString(), anyString(), anyString(), any());
            verify(leafB, never()).cancel(anyString(), anyString());
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        }
    }

    // 【補足】引き継ぎ先のいないドレイン中ワーカー a は、まだ保持している配置（ACTIVE / QUIESCING）だけを処理する。
    // 既に RELEASED の配置は 503 harness_pool_unavailable とし、b がプールに加わったら takeover で b に移す。
    @ParameterizedTest
    @CsvSource({"RELEASED,false", "QUIESCING,true", "ACTIVE,true"})
    void aDrainingOwnerWithNoSuccessorServesOnlyThePlacementsItStillHolds(String state, boolean keepsOwner) {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var owner = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 2, state);
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 3, "ACTIVE");
        var saved = new AtomicReference<>(owner);
        var snapshot = new AtomicReference<>(new HarnessDiscovery.Snapshot(List.of(a), true));
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        // Another Session still on the draining owner keeps it a member.
        // ドレイン中の所有者にまだ別のセッションがあるため、その所有者はメンバーに残る。
        when(placements.hasUnreleasedOwnership(owner.instanceId(), owner.bootId())).thenReturn(true);
        when(placements.takeover("tenant", "session", owner, "b", successor.bootId())).thenAnswer(call -> {
            saved.set(successor);
            return successor;
        });
        Map<String, Object> body = Map.of("kind", "fire_run");
        try (var pool = new HarnessPoolConnector(settings(), placements, snapshot::get,
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            when(clientA.readInstance()).thenReturn(Map.of("state", "DRAINED"));
            pool.refresh();
            if (keepsOwner) {
                pool.runAutomationOperation("tenant", "session", body);
                verify(leafA).runAutomationOperation("tenant", "session", body);
                var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
                verify(leafA).withPlacement(routed.capture(), any());
                assertThat(routed.getValue().placement().getInstanceId()).isEqualTo("a");
                assertThat(routed.getValue().placement().getPlacementEpoch()).isEqualTo(2);
            } else {
                // Nothing holds a released Session: the caller meets the
                // pool's 503, not the drained owner's not-found (#15795).
                // 解放したセッションを保持するものはないため、呼び出し元にはドレイン済み所有者の「見つから
                // ない」ではなくプールの 503 が届く（#15795）。
                assertThatThrownBy(() -> pool.runAutomationOperation("tenant", "session", body))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus()).isEqualTo(503);
                            assertThat(error.getCode()).isEqualTo("harness_pool_unavailable");
                        });
                verify(leafA, never()).withPlacement(any(), any());
                verify(leafA, never()).runAutomationOperation(anyString(), anyString(), any());
                snapshot.set(new HarnessDiscovery.Snapshot(List.of(a, b), true));
                pool.refresh();
                pool.runAutomationOperation("tenant", "session", body);
                verify(placements).takeover("tenant", "session", owner, "b", successor.bootId());
                verify(leafB).runAutomationOperation("tenant", "session", body);
            }
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        }
    }

    // 【補足】担当 a が到達不能と分かった後（refresh 時の失敗、または呼び出し時の転送エラー）は、
    // 引き継ぎ先ができるまで a に RPC を送らず、即座に 503 harness_pool_unavailable を返す（無駄なタイムアウト待ちを避ける）。
    // b が加わると takeover で b へ移り、呼び出しが成功する。
    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void aKnownUnreachableOwnerWaitsForCapacityWithoutFurtherRpcs(boolean refreshFailure) {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var b = endpoint("b", 4102);
        var leafA = leaf();
        var leafB = leaf();
        var clientA = client("a");
        var clientB = client("b");
        var first = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1, "ACTIVE");
        var successor = new Placement("tenant", "session", "workspace", "b", clientB.capabilities().getBootId(), 2, "ACTIVE");
        var saved = new AtomicReference<>(first);
        var snapshot = new AtomicReference<>(new HarnessDiscovery.Snapshot(List.of(a), true));
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        when(placements.hasUnreleasedOwnership(first.instanceId(), first.bootId())).thenReturn(true);
        when(placements.takeover("tenant", "session", first, "b", successor.bootId())).thenAnswer(call -> {
            saved.set(successor);
            return successor;
        });
        var transport = mock(DaemonTransportException.class);
        try (var pool = new HarnessPoolConnector(settings(), placements, snapshot::get,
                endpoint -> endpoint.instanceId().equals("a") ? leafA : leafB, null, null,
                endpoint -> endpoint.instanceId().equals("a") ? clientA : clientB)) {
            pool.refresh();
            if (refreshFailure) {
                when(clientA.readInstance()).thenThrow(transport);
                pool.refresh();
            } else {
                when(leafA.createOrLoad("tenant", "session", false)).thenThrow(transport);
                assertThatThrownBy(() -> pool.createOrLoad("tenant", "session", false)).isSameAs(transport);
            }
            for (int retry = 0; retry < 6; retry++) {
                assertThatThrownBy(() -> pool.createOrLoad("tenant", "session", false))
                        .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                            assertThat(error.getStatus()).isEqualTo(503);
                            assertThat(error.getCode()).isEqualTo("harness_pool_unavailable");
                        });
            }
            assertThat(saved.get()).isEqualTo(first);
            verify(leafA, times(refreshFailure ? 0 : 1)).createOrLoad("tenant", "session", false);
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
            doThrow(transport).when(clientA).readInstance();
            snapshot.set(new HarnessDiscovery.Snapshot(List.of(a, b), true));
            pool.refresh();
            pool.createOrLoad("tenant", "session", false);
            assertThat(saved.get()).isEqualTo(successor);
            verify(placements).takeover("tenant", "session", first, "b", successor.bootId());
            verify(leafB).createOrLoad("tenant", "session", false);
        }
    }

    // 【補足】所有権の解放（releaseOwnership）は指定 epoch 2 の配置に対してのみ行う。
    // 配置が epoch 3 に進んでいたら失敗し、新しい世代の担当を誤って解放しない。DB に解放の受領記録があればそれを返す（冪等）。
    @Test
    void ownershipReleaseNeverReassignsOrTargetsASuccessorEpoch() {
        var placements = placementStore();
        var endpoint = endpoint("a", 4101);
        var leaf = leaf();
        var client = client("a");
        String boot = client.capabilities().getBootId();
        var saved = new AtomicReference<>(new Placement("tenant", "session", "workspace", "a", boot, 2, "QUIESCING"));
        when(placements.get("tenant", "session")).thenAnswer(call -> saved.get());
        when(placements.releaseReceipt("tenant", "session", 2, "operation")).thenReturn(null);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(endpoint), true), ignored -> leaf,
                null, null, ignored -> client)) {
            pool.refresh();
            pool.releaseOwnership("tenant", "session", "operation", 2);
            verify(leaf).releaseOwnership("tenant", "session", "operation", 2);
            saved.set(new Placement("tenant", "session", "workspace", "a", boot, 3, "ACTIVE"));
            assertThatThrownBy(() -> pool.releaseOwnership("tenant", "session", "operation", 2))
                    .hasMessageContaining("Original Harness placement");
            var receipt = Map.<String, Object>of("operationId", "operation", "placementEpoch", 2L, "state", "RELEASED");
            when(placements.releaseReceipt("tenant", "session", 2, "operation")).thenReturn(receipt);
            assertThat(pool.releaseOwnership("tenant", "session", "operation", 2)).isEqualTo(receipt);
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
            verify(leaf, never()).releaseOwnership("tenant", "session", "operation", 3);
        }
    }

    // 【補足】RELEASED の配置を同じワーカー（同じ bootId）で再利用する場合でも、DB の takeover（CAS）で epoch を進めてから使う。
    // 解放済みの古い世代のまま書き込ませないため。
    @Test
    void releasedPlacementRequiresStoreCasBeforeSameBootReuse() {
        var placements = placementStore();
        var endpoint = endpoint("a", 4101);
        var leaf = leaf();
        var client = client("a");
        String boot = client.capabilities().getBootId();
        var released = new Placement("tenant", "session", "workspace", "a", boot, 2, "RELEASED");
        var successor = new Placement("tenant", "session", "workspace", "a", boot, 3, "ACTIVE");
        when(placements.get("tenant", "session")).thenReturn(released);
        when(placements.takeover("tenant", "session", released, "a", boot)).thenReturn(successor);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(endpoint), true), ignored -> leaf,
                null, null, ignored -> client)) {
            pool.refresh();
            pool.createOrLoad("tenant", "session", true);
            verify(placements).takeover("tenant", "session", released, "a", boot);
            verify(leaf).createOrLoad("tenant", "session", true);
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        }
    }

    // 【補足】ライフサイクル操作（close など）の確定では、通常の takeover ではなく、操作レコードに紐づけた
    // takeoverForLifecycle を使うことを検証する（操作単位で一意な引き継ぎにするため）。
    @Test
    void lifecycleHandoffUsesCanonicalOperationInsteadOfOrdinaryPlacementAdmission() {
        var placements = placementStore();
        var endpoint = endpoint("a", 4101);
        var leaf = leaf();
        var client = client("a");
        String boot = client.capabilities().getBootId();
        var released = new Placement("tenant", "session", "workspace", "a", boot, 2, "RELEASED");
        var successor = new Placement("tenant", "session", "workspace", "a", boot, 3, "ACTIVE");
        var operation = new OperationRecord("tenant", "session", "close", OperationKind.CLOSE, "request", "PENDING",
                "ADMITTED", "LEASED", "ACTIVE", null, "worker", 7, 0, null, 1);
        when(placements.get("tenant", "session")).thenReturn(released);
        when(placements.takeoverForLifecycle(operation, released, "a", boot)).thenReturn(successor);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(endpoint), true), ignored -> leaf,
                null, null, ignored -> client)) {
            pool.refresh();
            pool.settleLifecycle(operation);
            verify(placements).takeoverForLifecycle(operation, released, "a", boot);
            verify(leaf).settleLifecycle(operation);
            verify(placements, never()).takeover(anyString(), anyString(), any(), anyString(), anyString());
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        }
    }

    // 【補足】競合状態の検証: refresh がメンバー登録の途中（「閉じていない」確認の後）にいる間に close() が呼ばれても、
    // 後から登録されたクライアントが close され、リソースリークしないこと。CountDownLatch で 2 スレッドの順序を制御する。
    @Test
    void shutdownClosesAClientRegisteredAfterItsInitialClosedCheck() throws Exception {
        var placements = placementStore();
        var endpoint = endpoint("a", 4101);
        var leaf = leaf();
        var entered = new CountDownLatch(1);
        var continueRegistration = new CountDownLatch(1);
        var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(endpoint), true), ignored -> {
                    entered.countDown();
                    try {
                        if (!continueRegistration.await(5, TimeUnit.SECONDS)) {
                            throw new IllegalStateException("Timed out waiting for shutdown");
                        }
                    } catch (InterruptedException interrupted) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException(interrupted);
                    }
                    return leaf;
                }, null, null, ignored -> client("a"));
        var refresh = new Thread(pool::refresh);
        refresh.start();
        try {
            assertThat(entered.await(5, TimeUnit.SECONDS)).isTrue();
            pool.close();
            continueRegistration.countDown();
            refresh.join(5_000);
            assertThat(refresh.isAlive()).isFalse();
            verify(leaf).close();
            assertThatThrownBy(() -> pool.createOrLoad("tenant", "session", false))
                    .hasMessageContaining("No compatible Harness owner");
            verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
        } finally {
            continueRegistration.countDown();
            pool.close();
        }
    }

    // 【補足】安全でない構成を起動時に拒否する: バインディングキー未設定、Session Store 無効、
    // ループバック以外のリモートエンドポイントへの mTLS なし接続（http・https とも）。
    @Test
    void rejectsUnboundPoolAndRemotePlaintextEvenWhenLegacyOverrideIsAllowed() {
        var settings = settings();
        settings.getSessionStore().setBindingKey("");
        assertThatThrownBy(() -> new HarnessPoolConnector(settings, placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(), true), ignored -> leaf(), null, null, ignored -> client("a")))
                .hasMessageContaining("binding key");
        settings.getSessionStore().setBindingKey("binding-key-".repeat(4));
        settings.getSessionStore().setEnabled(false);
        assertThatThrownBy(() -> new HarnessPoolConnector(settings, placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(), true), ignored -> leaf(), null, null, ignored -> client("a")))
                .hasMessageContaining("enabled Session Store");
        assertThatThrownBy(() -> HarnessPoolConnector.validateEndpoint(
                new HarnessDiscovery.Endpoint("remote", URI.create("http://10.0.0.2:4170"), true), null))
                // 【補足】リモート（ループバック以外）への平文 http は拒否
                .hasMessageContaining("mTLS");
        assertThatThrownBy(() -> HarnessPoolConnector.validateEndpoint(
                new HarnessDiscovery.Endpoint("remote", URI.create("https://10.0.0.2:4170"), true), null))
                // 【補足】https でもクライアント証明書（mTLS）設定がなければ拒否
                .hasMessageContaining("mTLS");
    }

    // 【補足】RELEASED 配置の再開（recoverForWake）で「work pull の取得（claim）を待つ」のは、
    // work pull が有効かつプールが work-pull/1 を公開している場合だけ（判定表 CsvSource: enabled, advertised, gated）。
    // 待つ場合: 需要（demand）を記録し、経過 1 秒（< 30 秒の待機上限）なら harness_placement_released（待機コード）で返す。
    // 経過 30 秒以上になったら待つのをやめ、通常どおり takeover で再開する。新規セッション（fresh）は需要を記録しない。
    @ParameterizedTest
    @CsvSource({"true,true,true", "false,true,false", "true,false,false"})
    void releasedPlacementWaitsForAClaimOnlyWithPullOnAndAWorkPullPool(boolean enabled, boolean advertised,
            boolean gated) {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var leafA = leaf();
        var clientA = client("a");
        if (advertised) {
            when(clientA.capabilities().getFeatures())
                    .thenReturn(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "work-pull/1"));
        }
        String boot = clientA.capabilities().getBootId();
        var released = new Placement("tenant", "session", "workspace", "a", boot, 1, "RELEASED");
        when(placements.get("tenant", "session")).thenReturn(released);
        when(placements.recordDemand("tenant", "session")).thenReturn(1_000L);
        when(placements.takeover(eq("tenant"), eq("session"), eq(released), eq("a"), anyString()))
                .thenReturn(new Placement("tenant", "session", "workspace", "a", boot, 2, "ACTIVE"));
        when(placements.assign(eq("tenant"), eq("fresh"), eq("a"), anyString()))
                .thenReturn(new Placement("tenant", "fresh", "workspace", "a", boot, 1, "ACTIVE"));
        var demands = new AtomicInteger();
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leafA, null, null,
                ignored -> clientA)) {
            if (enabled) {
                pool.enableWorkPull(false);
            }
            pool.onClaimDemand(demands::incrementAndGet);
            pool.refresh();
            pool.recoverForWake("tenant", "fresh");
            verify(placements, never()).recordDemand("tenant", "fresh");
            if (gated) {
                assertThatThrownBy(() -> pool.recoverForWake("tenant", "session"))
                        .isInstanceOf(ManagedAgentException.class).extracting("code")
                        .isEqualTo("harness_placement_released");
                assertThat(demands).hasValue(1);
                verify(placements, never()).takeover(any(), any(), any(), any(), any());
                when(placements.recordDemand("tenant", "session")).thenReturn(30_000L);
            }
            pool.recoverForWake("tenant", "session");
            verify(placements).takeover(eq("tenant"), eq("session"), eq(released), eq("a"), anyString());
            verify(leafA).recoverForWake("tenant", "session");
            if (!gated) {
                verify(placements, never()).recordDemand(anyString(), anyString());
            }
        }
    }

    // 【補足】プッシュ型で受け付けるメンバーがいなくても需要は記録される。待機上限を超えても受け付け先がなければ
    // 503 harness_pool_unavailable。退避中の a は新規 claim は不可だが、自分の配置の再提示（reoffer）は受け付ける。
    @Test
    void claimDemandIsRecordedEvenWithoutAnAcceptingPushMember() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var clientA = client("a");
        when(clientA.capabilities().getFeatures())
                .thenReturn(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "work-pull/1"));
        when(clientA.readInstance()).thenReturn(Map.of("state", "QUIESCING"));
        var released = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 1,
                "RELEASED");
        when(placements.get("tenant", "session")).thenReturn(released);
        when(placements.hasUnreleasedOwnership("a", released.bootId())).thenReturn(true);
        when(placements.recordDemand("tenant", "session")).thenReturn(0L);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            pool.enableWorkPull(false);
            pool.refresh();
            assertThat(pool.acceptsWorkPullClaims("a", released.bootId())).isFalse();
            assertThat(pool.acceptsWorkPullReoffers("a", released.bootId())).isTrue();
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "session"))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_placement_released");
            verify(placements).recordDemand("tenant", "session");
            when(placements.recordDemand("tenant", "session")).thenReturn(30_000L);
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "session"))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_pool_unavailable");
        }
    }

    // 【補足】work pull の claim を受け付けるのは、work pull 有効時に、work-pull/1 をネゴシエーションした
    // メンバー本人（instanceId と bootId が一致）だけ。claimLoad は取得された配置（epoch 3）と writer token 付きで担当へ届く。
    @Test
    void workPullClaimsComeFromNegotiatedMembersAndCarryTheClaimedPlacement() {
        var a = endpoint("a", 4101);
        var leafA = leaf();
        var clientA = client("a");
        when(clientA.capabilities().getFeatures())
                .thenReturn(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "work-pull/1"));
        String boot = clientA.capabilities().getBootId();
        when(leafA.passiveWakeLoad("tenant", "session")).thenReturn(Map.of("sessionId", "session"));
        try (var pool = new HarnessPoolConnector(settings(), placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leafA, null, null,
                ignored -> clientA)) {
            pool.refresh();
            assertThat(pool.acceptsWorkPullClaims("a", boot)).isFalse();
            assertThat(pool.acceptsWorkPullReoffers("a", boot)).isFalse();
            pool.enableWorkPull(false);
            assertThat(pool.acceptsWorkPullClaims("a", boot)).isTrue();
            assertThat(pool.acceptsWorkPullReoffers("a", boot)).isTrue();
            assertThat(pool.acceptsWorkPullClaims("a", "other-boot")).isFalse();
            assertThat(pool.acceptsWorkPullReoffers("a", "other-boot")).isFalse();
            assertThat(pool.acceptsWorkPullClaims("z", boot)).isFalse();
            assertThat(pool.acceptsWorkPullReoffers("z", boot)).isFalse();
            var claimed = new Placement("tenant", "session", "workspace", "a", boot, 3, "ACTIVE");
            assertThat(pool.claimLoad("tenant", "session", claimed)).containsEntry("sessionId", "session");
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(leafA).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().placement().getPlacementEpoch()).isEqualTo(3);
            assertThat(routed.getValue().placement().getInstanceId()).isEqualTo("a");
            assertThat(routed.getValue().writerToken()).isNotBlank();
        }
    }

    // 【補足】ポーリングが途絶えた（失効した）pull holder には呼び出しを送らず、そのセッションは新たな claim を待つ（待機コード）。
    @Test
    void aLapsedPullHolderIsUnreachableAndItsSessionWaitsForAClaim() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var leafA = leaf();
        var clientA = client("a");
        when(clientA.capabilities().getFeatures())
                .thenReturn(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1", "work-pull/1"));
        var held = new Placement("tenant", "session", "workspace", "a", clientA.capabilities().getBootId(), 3,
                "ACTIVE");
        doReturn(new HarnessPlacementStore.Holder(held, true, false)).when(placements).holder("tenant", "session");
        when(placements.recordDemand("tenant", "session")).thenReturn(1_000L);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leafA, null, null,
                ignored -> clientA)) {
            pool.enableWorkPull(false);
            pool.refresh();
            // A lapsed holder is no Turn's hand-off target; its Session waits for a claim instead.
            // 保持権が失効した所有者はターンの引き継ぎ先にならない。そのセッションは新たな操作権取得を
            // 待つ。
            assertThat(pool.pullHolderBoot("tenant", "session")).isNull();
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "session"))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_placement_released");
            verify(placements).recordDemand("tenant", "session");
            verify(leafA, never()).recoverForWake(anyString(), anyString());
            verify(placements, never()).takeover(any(), any(), any(), any(), any());
        }
    }

    // 【補足】新規セッションが claim を待つのは、first-placement が有効で、かつポーラーが直近のポーリングで空き枠あり
    // （placesNew=true）と通知した場合だけ。手順:
    //   1. first-placement 無効（flag-off）や空き枠なし（poller-full）なら待たずに a へ assign
    //   2. 条件が揃うと、仮想スレッド上の呼び出し元は最大約 2 秒待ってから待機コードを返す
    //   3. プラットフォームスレッド（定期走査）は待たずに即座に待機コードを返す
    //   4. 需要の経過が 30 秒以上になれば待つのをやめて assign する
    @Test
    void aNewSessionWaitsForAClaimOnlyWhileAFirstPlacementPollerLastPolledWithASlot() throws Exception {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var clientA = client("a");
        String boot = clientA.capabilities().getBootId();
        when(placements.assign(eq("tenant"), anyString(), eq("a"), eq(boot))).thenAnswer(call ->
                new Placement("tenant", call.getArgument(1), "workspace", "a", boot, 1, "ACTIVE"));
        when(placements.recordDemand(eq("tenant"), anyString())).thenReturn(1_000L);
        byte[] document = "{\"v\":1}".getBytes(StandardCharsets.UTF_8);
        try (var pool = new HarnessPoolConnector(settings(), placements,
                () -> new HarnessDiscovery.Snapshot(List.of(a), true), ignored -> leaf(), null, null,
                ignored -> clientA)) {
            pool.refresh();
            pool.enableWorkPull(true);
            pool.recordHolderPoller("b", "boot-b", document, true);
            pool.recoverForWake("tenant", "flag-off");
            pool.enableFirstPlacement();
            pool.recordHolderPoller("b", "boot-b", document, false);
            pool.recoverForWake("tenant", "poller-full");
            verify(placements, never()).recordDemand(anyString(), anyString());
            verify(placements).assign("tenant", "flag-off", "a", boot);
            verify(placements).assign("tenant", "poller-full", "a", boot);

            pool.recordHolderPoller("b", "boot-b", document, true);
            long started = System.nanoTime();
            assertThatThrownBy(() -> virtually(() -> pool.recoverForWake("tenant", "fresh")))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_placement_released");
            assertThat(System.nanoTime() - started).isGreaterThanOrEqualTo(TimeUnit.MILLISECONDS.toNanos(1_900));
            verify(placements).recordDemand("tenant", "fresh");
            verify(placements, never()).assign(eq("tenant"), eq("fresh"), anyString(), anyString());
            // A sweep on a platform thread gets the wait code at once.
            // プラットフォームスレッド上の走査には待機を示すコードが直ちに返る。
            started = System.nanoTime();
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "swept"))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_placement_released");
            assertThat(System.nanoTime() - started).isLessThan(TimeUnit.MILLISECONDS.toNanos(1_000));

            when(placements.recordDemand("tenant", "fresh")).thenReturn(30_000L);
            pool.recoverForWake("tenant", "fresh");
            verify(placements).assign("tenant", "fresh", "a", boot);
        }
    }

    // 【補足】待機中にポーラーが claim をコミットしたら、呼び出し元はそのポーラーのチャネル経由で処理を続ける
    // （channelLeaf に届き、プールのメンバー a や assign は使わない）。
    @Test
    void aCallerThatSeesTheClaimWithinItsWaitProceedsThroughTheClaimersChannel() throws Throwable {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var leafA = leaf();
        var clientA = client("a");
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        var claimed = new Placement("tenant", "fresh", "workspace", "b", boot, 1, "ACTIVE");
        var committed = new AtomicBoolean();
        doAnswer(call -> committed.get() ? new HarnessPlacementStore.Holder(claimed, true, true)
                : new HarnessPlacementStore.Holder(null, false, true)).when(placements).holder("tenant", "fresh");
        // The poller claims as soon as the demand is recorded.
        // 需要が記録され次第、ポーラーが操作権を取得する。
        when(placements.recordDemand("tenant", "fresh")).thenAnswer(call -> {
            committed.set(true);
            return 0L;
        });
        // Mockito's static stub is thread-local, so the whole case runs on a virtual thread, where callers wait.
        // Mockito の静的スタブはスレッドローカルなので、呼び出し元が待機する仮想スレッド上でケース全体を
        // 実行する。
        virtually(() -> {
            var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
            when(builder.build()).thenReturn(channelClient);
            try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                    var pool = new HarnessPoolConnector(settings(), placements,
                            () -> new HarnessDiscovery.Snapshot(List.of(a), true),
                            endpoint -> "holder-channel.invalid".equals(endpoint.baseUri().getHost())
                                    ? channelLeaf : leafA,
                            null, null, ignored -> clientA)) {
                sdk.when(HostedHarnessClient::builder).thenReturn(builder);
                pool.refresh();
                pool.useHolderChannel(mock(HarnessRequestStore.class));
                pool.enableWorkPull(true);
                pool.enableFirstPlacement();
                pool.recordHolderPoller("b", boot, "{\"v\":1}".getBytes(StandardCharsets.UTF_8), true);

                pool.recoverForWake("tenant", "fresh");

                verify(channelLeaf).recoverForWake("tenant", "fresh");
                verify(leafA, never()).recoverForWake(anyString(), anyString());
                verify(placements, never()).assign(anyString(), anyString(), anyString(), anyString());
            }
        });
    }

    // 【補足】生存中の pull holder へは、リクエストチャネル（useHolderChannel 設定後）経由でのみ到達し、
    // プロセスごとに SDK クライアントを 1 つだけ作って使い回すこと（builder.build() は 1 回）を検証する。
    // チャネル未設定なら 503。client files の中継は非対応。イベントはストリームでなく pushEvents で送る。
    // 何も保持しなくなった後の refresh でチャネルクライアントを close する。
    @Test
    void aLivePullHolderIsReachedOnlyThroughOneChannelClientPerProcess() {
        var placements = placementStore();
        var b = endpoint("b", 4102);
        var leafB = leaf();
        var clientB = client("b");
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = clientB.capabilities().getBootId();
        when(channelClient.capabilities().getBootId()).thenReturn(boot);
        var held = new Placement("tenant", "session", "workspace", "b", boot, 3, "ACTIVE");
        doReturn(new HarnessPlacementStore.Holder(held, true, true)).when(placements).holder("tenant", "session");
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = new HarnessPoolConnector(settings(), placements,
                        () -> new HarnessDiscovery.Snapshot(List.of(b), true),
                        endpoint -> "holder-channel.invalid".equals(endpoint.baseUri().getHost())
                                ? channelLeaf : leafB,
                        null, null, ignored -> clientB)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            pool.refresh();
            assertThatThrownBy(() -> pool.recoverForWake("tenant", "session"))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_pool_unavailable");

            pool.useHolderChannel(mock(HarnessRequestStore.class));
            pool.recoverForWake("tenant", "session");
            pool.recoverForWake("tenant", "session");
            verify(channelLeaf, times(2)).recoverForWake("tenant", "session");
            verify(leafB, never()).recoverForWake(anyString(), anyString());
            verify(builder).httpClient(any(HarnessRequestChannel.class));
            verify(builder, times(1)).build();
            var routed = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(channelLeaf, atLeastOnce()).withPlacement(routed.capture(), any());
            assertThat(routed.getValue().sessionId()).isEqualTo("session");
            assertThatThrownBy(() -> pool.clientFilesOperation("tenant", "session", Map.of()))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("client_files_relay_unavailable");
            // Its Turns push their events through the same channel instead of streaming.
            // そのセッションのターンはイベントストリームを開かず、同じチャネル経由でイベントをプッシュ
            // する。
            assertThat(pool.pullHolderBoot("tenant", "session")).isEqualTo(boot);
            pool.pushEvents("tenant", "session", "turn", "prompt", "epoch", 4);
            verify(channelLeaf).pushEvents("tenant", "session", "turn", "prompt", "epoch", 4);
            verify(leafB, never()).pushEvents(anyString(), anyString(), anyString(), anyString(), anyString(),
                    anyLong());

            // A holder that no longer owns anything gives its channel client back.
            // 何も所有しなくなった保持者は自身のチャネルクライアントを返却する。
            pool.refresh();
            verify(channelLeaf).close();
        }
    }

    // 【補足】プールのメンバーでないポーラー b でも、recordHolderPoller で記録されれば claim でき、
    // claimLoad は b 自身のチャネル経由で作られる。記録前は 503。チャネル無効（enableWorkPull(false)）に戻すとメンバー条件のみになる。
    @Test
    void aRecordedHolderPollerClaimsOutsideThePoolAndItsOwnChannelBuildsTheLoad() {
        var placements = placementStore();
        var a = endpoint("a", 4101);
        var leafA = leaf();
        var clientA = client("a");
        var channelLeaf = leaf();
        var channelClient = client("b");
        String boot = channelClient.capabilities().getBootId();
        var next = new Placement("tenant", "session", "workspace", "b", boot, 4, "ACTIVE");
        doReturn(Map.of("passiveManagedRuntimeRecovery", true)).when(channelLeaf).passiveWakeLoad("tenant", "session");
        var builder = mock(HostedHarnessClient.Builder.class, RETURNS_SELF);
        when(builder.build()).thenReturn(channelClient);
        try (var sdk = mockStatic(HostedHarnessClient.class, CALLS_REAL_METHODS);
                var pool = new HarnessPoolConnector(settings(), placements,
                        () -> new HarnessDiscovery.Snapshot(List.of(a), true),
                        endpoint -> "holder-channel.invalid".equals(endpoint.baseUri().getHost())
                                ? channelLeaf : leafA,
                        null, null, ignored -> clientA)) {
            sdk.when(HostedHarnessClient::builder).thenReturn(builder);
            pool.refresh();
            pool.useHolderChannel(mock(HarnessRequestStore.class));
            pool.enableWorkPull(true);
            // The pool advertises no work-pull/1, yet the gate is on: pollers need not be members.
            // プールは work-pull/1 を公開していないが、判定は有効である。ポーラーはプールのメンバーでなく
            // てもよい。
            assertThat(pool.acceptsWorkPullClaims("b", boot)).isFalse();
            assertThatThrownBy(() -> pool.claimLoad("tenant", "session", next))
                    .isInstanceOf(ManagedAgentException.class).extracting("code")
                    .isEqualTo("harness_pool_unavailable");

            pool.recordHolderPoller("b", boot, "{\"v\":1}".getBytes(StandardCharsets.UTF_8), false);
            assertThat(pool.acceptsWorkPullClaims("b", boot)).isTrue();
            assertThat(pool.acceptsWorkPullReoffers("b", boot)).isTrue();
            assertThat(pool.claimLoad("tenant", "session", next))
                    .isEqualTo(Map.of("passiveManagedRuntimeRecovery", true));
            verify(builder).httpClient(any(HarnessRequestChannel.class));
            var built = ArgumentCaptor.forClass(QwenHostedHarnessConnector.PoolCall.class);
            verify(channelLeaf).withPlacement(built.capture(), any());
            assertThat(built.getValue().placement().getInstanceId()).isEqualTo("b");
            assertThat(built.getValue().placement().getPlacementEpoch()).isEqualTo(4);
            verify(leafA, never()).passiveWakeLoad(anyString(), anyString());

            // Without ingest the channel is off, so only the member rule applies again.
            // 取り込みがなければチャネルは無効で、再びメンバーの条件だけを適用する。
            pool.enableWorkPull(false);
            assertThat(pool.acceptsWorkPullClaims("b", boot)).isFalse();
        }
    }

    // 【補足】例外を投げられる Runnable 相当の関数型インターフェース（virtually() に渡す処理）。
    private interface Call {
        void run() throws Exception;
    }

    /** Runs the call on a virtual thread, as the dispatcher does, rethrowing its failure.
     * ディスパッチャーと同様に仮想スレッド上で呼び出しを実行し、失敗は投げ直す。
     */
    private static void virtually(Call call) throws Throwable {
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            executor.submit(() -> {
                call.run();
                return null;
            }).get();
        } catch (ExecutionException failure) {
            throw failure.getCause();
        }
    }

    // 【補足】メンバー用コネクターのモック。withPlacement(PoolCall, Supplier) は渡された Supplier をそのまま実行するようにし、
    // 呼び出し本体（createOrLoad など）がこのモック上で記録されるようにする。
    private static QwenHostedHarnessConnector leaf() {
        var leaf = mock(QwenHostedHarnessConnector.class);
        doAnswer(call -> ((Supplier<?>) call.getArgument(1)).get()).when(leaf).withPlacement(any(), any());
        when(leaf.attachedSessions()).thenReturn(List.of());
        return leaf;
    }

    private static HarnessDiscovery.Endpoint endpoint(String id, int port) {
        return new HarnessDiscovery.Endpoint(id, URI.create("http://127.0.0.1:" + port), true);
        // 【補足】上はループバック宛てのエンドポイントなので、平文 http でも mTLS 検証に引っかからない。
    }

    // 【補足】SDK クライアントのモック。毎回ランダムな bootId（プロセスの起動ごとの ID）を持ち、
    // 最小限の機能（harness-pool-owner/1, harness-instance-lifecycle/1）を公開し、状態は ACCEPTING（受付中）。
    private static HostedHarnessClient client(String id) {
        var client = mock(HostedHarnessClient.class);
        var capabilities = mock(HostedHarnessCapabilities.class);
        when(client.capabilities()).thenReturn(capabilities);
        when(capabilities.getBootId()).thenReturn(UUID.randomUUID().toString());
        when(capabilities.getInstanceId()).thenReturn(id);
        when(capabilities.getFeatures()).thenReturn(List.of("harness-pool-owner/1", "harness-instance-lifecycle/1"));
        when(capabilities.getLifecycleV2Profiles()).thenReturn(List.of());
        when(client.readInstance()).thenReturn(Map.of("state", "ACCEPTING"));
        return client;
    }

    // 【補足】プールのディスカバリー方式は static（設定で列挙）のみ対応。kubernetes などは起動時に拒否する。
    @Test
    void refusesNonStaticPoolDiscovery() {
        var properties = settings();
        properties.getHarness().getPool().setDiscovery("kubernetes");
        assertThatThrownBy(() -> new HarnessPoolConnector(properties, placementStore(),
                () -> new HarnessDiscovery.Snapshot(List.of(), true), ignored -> leaf(), null))
                .isInstanceOf(IllegalStateException.class)
                .hasMessage("Harness pool discovery must be static");
    }

    // 【補足】テスト共通の設定: ハーネストークン・機能ダイジェスト・Session Store（有効、バインディングキー付き）。
    private static ManagedAgentProperties settings() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setToken("test-token");
        properties.getHarness().setCapabilityDigest(DIGEST);
        properties.getSessionStore().setBindingKey("binding-key-".repeat(4));
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setWorkspaceId("workspace");
        return properties;
    }

    /** A placement store whose holder read follows its stubbed get and is never pull-held.
     * 保持者の読み取りがスタブ化した get に従い、プル側が保持した状態にはならない配置ストア。
     */
    private static JdbcHarnessPlacementStore placementStore() {
        var placements = mock(JdbcHarnessPlacementStore.class);
        when(placements.holder(anyString(), anyString())).thenAnswer(call -> new HarnessPlacementStore.Holder(
                placements.get(call.getArgument(0), call.getArgument(1)), false, true));
        return placements;
    }
}
