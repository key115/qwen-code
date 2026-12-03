/*
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedExtensionRecordStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: セッション単位の拡張（Extension）設定を管理する ManagedExtensionManagementService の単体テスト。
// このサービスは REST API からの「拡張の適用（submit）」「現在状態の照会（query）」「操作の照会（lookup）」を受け、
// セッション設定レコード（ManagedExtensionRecordStore）とハーネス（HarnessConnector、エージェント実行側）を橋渡しする。
// 依存はすべて Mockito のモックで置き換え、主に次の 2 点を検証する:
//   1. 冪等性（idempotency）: 同じ冪等キーの再送は既存の操作を返し、権限チェックを再実行しない
//   2. スナップショット（query の結果）の degradedComponents（機能が縮退した構成要素）の正規化と検証
class ManagedExtensionManagementServiceTest {
    // 【補足】受理済み（admitted）の適用操作の再送（replay）は、ソース（拡張の配布元）の権限チェックをスキップするが、
    // 新しい選択（別の冪等キー）では権限チェックが必要であることを検証する。
    // なぜ: 受理時点で権限は確認済み。その後に権限が取り消されても、同じ要求の再送で既存操作の状態を取れないと、
    // ネットワーク断などで応答を失ったクライアントが自分の操作を追跡できなくなるため。
    // 手順:
    //   1. 冪等キー "original" から決定的に作られる operationId で、受理済み（phase=preparing）のレコードを用意
    //   2. authorizeSelection は 404（取り消し済み）を投げるようにしておく
    //   3. 同じキー・同じ内容で submit → 既存の operationId が返り、authorizeSelection は呼ばれない
    //   4. 同じキーで内容（expectedConfigRevision）を変える → idempotency_conflict
    //   5. 新しいキー "new" → 権限チェックが走り 404
    @Test
    void admittedApplyReplaySkipsSourcePermissionButNewSelectionsDoNot() {
        var json = new ObjectMapper();
        var store = mock(SessionPolicyStore.class);
        var sessions = mock(ManagedAgentService.class);
        var records = mock(ManagedExtensionRecordStore.class);
        var packages = mock(ManagedExtensionPackageService.class);
        var harness = mock(HarnessConnector.class);
        var session = mock(SessionRecord.class);
        var workspace = mock(com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding.class);
        when(session.workspace()).thenReturn(workspace);
        when(workspace.getWorkspaceId()).thenReturn("workspace");
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(store.requireExtensionManagement(anyString(), anyString(), anyString(), anyString(), org.mockito.ArgumentMatchers.anyBoolean())).thenReturn(session);
        when(harness.supportsSessionExtensions()).thenReturn(true);
        // 【補足】サービス側と同じ規則で operationId を計算する（名前ベース UUID。NUL 区切りでテナント・アクター・セッション・冪等キーを連結）。
        String operation = java.util.UUID.nameUUIDFromBytes("managed-extension-apply\0tenant\0actor\0session\0original"
                .getBytes(java.nio.charset.StandardCharsets.UTF_8)).toString();
        var command = json.createObjectNode().put("expectedConfigRevision", 0);
        command.putArray("extensions").addObject().put("extensionId", "ext_source").put("packageRevision", 1).put("packageDigest", "a".repeat(64));
        // 【補足】既に受理済みの操作を表すセッション設定レコード。command には元の要求内容（actorKey はアクター ID の SHA-256）を保存してある。
        var accepted = json.createObjectNode().put("kind", "hosted-extension-config").put("operationId", operation)
                .put("phase", "preparing").put("mode", "apply").put("configRevision", 1).put("previousConfigRevision", 0);
        accepted.putNull("previousRecordRef").putNull("bundleRef").putNull("error");
        var savedCommand = accepted.putObject("command").put("operationId", operation)
                .put("actorKey", org.apache.commons.codec.digest.DigestUtils.sha256Hex("actor")).put("expectedRevision", 0);
        savedCommand.set("extensions", command.get("extensions"));
        when(records.currentMcpSettings("tenant", "session")).thenReturn(accepted);
        org.mockito.Mockito.doThrow(new ManagedAgentException(404, "extension_package_not_found", "revoked"))
                .when(packages).authorizeSelection(anyString(), anyString(), anyString(), any());
        var service = new ManagedExtensionManagementService(store, sessions, records, packages, json, harness);
        assertThat(service.submit("tenant", "actor", "session", "original", command).path("operation").path("operationId").asText()).isEqualTo(operation);
        verify(packages, never()).authorizeSelection(anyString(), anyString(), anyString(), any());
        command.put("expectedConfigRevision", 1);
        assertThatThrownBy(() -> service.submit("tenant", "actor", "session", "original", command))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("idempotency_conflict"));
        assertThatThrownBy(() -> service.submit("tenant", "actor", "session", "new", command))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getStatus()).isEqualTo(404));
        verify(harness, never()).applyExtensions(anyString(), anyString(), any());
    }

    // 【補足】ワークスペースを持たない旧形式（legacy）のセッションでは、拡張管理が「非対応（supported=false）」と報告され、
    // 一度も送信されていない冪等キーの lookup は 404 extension_operation_not_found になることを確認する。
    @Test
    void lookupRejectsUnknownKeyWhenSessionHasNoWorkspace() {
        SessionPolicyStore store = mock(SessionPolicyStore.class);
        ManagedAgentService sessions = mock(ManagedAgentService.class);
        SessionRecord session = mock(SessionRecord.class);
        when(sessions.requireReadableSession("tenant", "actor", "legacy")).thenReturn(session);
        when(session.workspace()).thenReturn(null);
        ManagedExtensionManagementService service = new ManagedExtensionManagementService(store, sessions,
                mock(ManagedExtensionRecordStore.class), mock(ManagedExtensionPackageService.class), new ObjectMapper(),
                mock(HarnessConnector.class));

        assertThat(service.query("tenant", "actor", "legacy", null).path("supported").asBoolean()).isFalse();
        assertThatThrownBy(() -> service.lookup("tenant", "actor", "legacy", "never-submitted"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(404);
                    assertThat(error.getCode()).isEqualTo("extension_operation_not_found");
                });
    }

    // 【補足】有効なバンドル（適用済みの拡張設定一式）に degradedComponents があれば、スナップショットに
    // 拡張 ID ごとに報告される。一方、extensions / requestedExtensions の各ピンは 3 フィールド
    // （extensionId・packageRevision・packageDigest）のままで、縮退情報が混ざらない（API の形を変えない）こと。
    @Test
    void snapshotReportsActivePackageDegradationWithoutChangingPinShapes() {
        var service = serviceWithActiveBundle(bundleWithDegradation("[\"hooks\"]"));
        var snapshot = service.query("tenant", "actor", "session", null);
        assertThat(snapshot.path("degradedComponents").path("ext_mixed").toString()).isEqualTo("[\"hooks\"]");
        assertThat(snapshot.path("extensions").get(0).path("extensionId").asText()).isEqualTo("ext_mixed");
        assertThat(snapshot.path("extensions").get(0).size()).isEqualTo(3);
        assertThat(snapshot.path("requestedExtensions").get(0).size()).isEqualTo(3);
    }

    // 【補足】縮退がない（フィールドなし・空配列）場合は degradedComponents キー自体を出力しない。
    @Test
    void snapshotOmitsDegradationWhenNothingDegraded() {
        assertThat(serviceWithActiveBundle(bundleWithDegradation(null))
                .query("tenant", "actor", "session", null).has("degradedComponents")).isFalse();
        assertThat(serviceWithActiveBundle(bundleWithDegradation("[]"))
                .query("tenant", "actor", "session", null).has("degradedComponents")).isFalse();
    }

    // 【補足】保存済みバンドルの degradedComponents が不正なら、黙って無視せず session_config_corrupt として拒否する。
    // 不正例: 縮退対象として認められない値（skills）、重複、配列でない文字列、null。
    // 縮退し得る構成要素は mcp と hooks のみ（サービス側で Set.of("mcp", "hooks") により検査）。
    @Test
    void snapshotRejectsMalformedDegradationAsCorrupt() {
        for (String malformed : new String[]{"[\"skills\"]", "[\"hooks\",\"hooks\"]", "\"hooks\"", "[\"mcp\",\"hooks\",\"mcp\"]", "null"}) {
            var service = serviceWithActiveBundle(bundleWithDegradation(malformed));
            assertThatThrownBy(() -> service.query("tenant", "actor", "session", null))
                    .isInstanceOfSatisfying(ManagedAgentException.class,
                            error -> assertThat(error.getCode()).isEqualTo("session_config_corrupt"));
        }
    }

    // 【補足】縮退構成要素は正規の順序（mcp → hooks）に並べ替えて返す。保存時の順序に依存しない安定した出力にするため。
    @Test
    void snapshotNormalizesDegradationToCanonicalOrder() {
        var service = serviceWithActiveBundle(bundleWithDegradation("[\"hooks\",\"mcp\"]"));
        assertThat(service.query("tenant", "actor", "session", null)
                .path("degradedComponents").path("ext_mixed").toString()).isEqualTo("[\"mcp\",\"hooks\"]");
    }

    // 【補足】適用中（committed、まだ有効化されていない）の要求バンドルと、現在有効な（active）バンドルが異なる場合、
    // degradedComponents は「実際に有効なバンドル」のものを報告することを検証する。
    // レコード構成: committed レコード（configRevision=2、bundle-b = ext_pending, mcp 縮退）が
    // previousRecordRef で active な祖先レコード（record-a → bundle-a = ext_mixed, hooks 縮退）を指している。
    // 期待: degradedComponents は ext_mixed の hooks のみ、extensions は ext_mixed、requestedExtensions は ext_pending。
    // まだ有効でない要求側の縮退を報告すると、利用者が現在の状態を誤解するため。
    @Test
    void snapshotReportsDegradationFromTheActiveBundleNotTheRequestedOne() {
        var json = new ObjectMapper();
        var store = mock(SessionPolicyStore.class);
        var sessions = mock(ManagedAgentService.class);
        var records = mock(ManagedExtensionRecordStore.class);
        var packages = mock(ManagedExtensionPackageService.class);
        var harness = mock(HarnessConnector.class);
        var session = mock(SessionRecord.class);
        var workspace = mock(com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding.class);
        when(session.workspace()).thenReturn(workspace);
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(packages.supported()).thenReturn(true);
        when(harness.supportsSessionExtensions()).thenReturn(true);
        String operation = java.util.UUID.randomUUID().toString();
        var activeAncestor = json.createObjectNode().put("kind", "hosted-extension-config").put("phase", "active").put("mode", "apply")
                .put("operationId", operation).put("configRevision", 1).put("previousConfigRevision", 0);
        activeAncestor.putObject("bundleRef").put("resourceId", "bundle-a").put("kind", "managed-extension-config-bundle")
                .put("schemaVersion", 1).put("byteLength", 0).put("digest", "a".repeat(64));
        activeAncestor.putNull("previousRecordRef").putNull("error");
        var committed = json.createObjectNode().put("kind", "hosted-extension-config").put("phase", "committed").put("mode", "apply")
                .put("operationId", operation).put("configRevision", 2).put("previousConfigRevision", 1);
        committed.putObject("bundleRef").put("resourceId", "bundle-b").put("kind", "managed-extension-config-bundle")
                .put("schemaVersion", 1).put("byteLength", 0).put("digest", "a".repeat(64));
        committed.putObject("previousRecordRef").put("resourceId", "record-a").put("kind", "managed-config_install")
                .put("schemaVersion", 1).put("byteLength", 2).put("digest", "a".repeat(64));
        committed.putNull("error");
        when(records.currentMcpSettings("tenant", "session")).thenReturn(committed);
        String activeBundle = bundleWithDegradation("[\"hooks\"]");
        String requestedBundle = "{\"kind\":\"managed-extension-config-bundle\",\"formatVersion\":1,\"configRevision\":2,\"packages\":[{\"pin\":{\"extensionId\":\"ext_pending\",\"packageRevision\":1,\"packageDigest\":\""
                + "c".repeat(64) + "\"},\"degradedComponents\":[\"mcp\"]}]}";
        // 【補足】リソース ID に応じて保存済みリソース（祖先レコード or バンドル JSON）を返すモック。digest は内容の SHA-256 を正しく計算して渡す。
        when(records.readCommittedResource(anyString(), anyString(), any())).thenAnswer(invocation -> {
            JsonNode ref = invocation.getArgument(2);
            String resourceId = ref.path("resourceId").asText();
            if ("record-a".equals(resourceId)) {
                byte[] recordBytes = activeAncestor.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8);
                return new com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource(
                        resourceId, "managed-config_install", 1, recordBytes.length,
                        org.apache.commons.codec.digest.DigestUtils.sha256Hex(recordBytes), recordBytes);
            }
            byte[] bytes = ("bundle-b".equals(resourceId) ? requestedBundle : activeBundle)
                    .getBytes(java.nio.charset.StandardCharsets.UTF_8);
            return new com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource(
                    resourceId, "managed-extension-config-bundle", 1, bytes.length,
                    org.apache.commons.codec.digest.DigestUtils.sha256Hex(bytes), bytes);
        });
        var service = new ManagedExtensionManagementService(store, sessions, records, packages, json, harness);
        var snapshot = service.query("tenant", "actor", "session", null);
        assertThat(snapshot.path("degradedComponents").path("ext_mixed").toString()).isEqualTo("[\"hooks\"]");
        assertThat(snapshot.path("degradedComponents").has("ext_pending")).isFalse();
        assertThat(snapshot.path("extensions").get(0).path("extensionId").asText()).isEqualTo("ext_mixed");
        assertThat(snapshot.path("requestedExtensions").get(0).path("extensionId").asText()).isEqualTo("ext_pending");
    }

    // 【補足】テスト用ヘルパー: 指定のバンドル JSON が「現在有効（phase=active）」として保存されている状態のサービスを組み立てる。
    private ManagedExtensionManagementService serviceWithActiveBundle(String bundleJson) {
        var json = new ObjectMapper();
        var store = mock(SessionPolicyStore.class);
        var sessions = mock(ManagedAgentService.class);
        var records = mock(ManagedExtensionRecordStore.class);
        var packages = mock(ManagedExtensionPackageService.class);
        var harness = mock(HarnessConnector.class);
        var session = mock(SessionRecord.class);
        var workspace = mock(com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding.class);
        when(session.workspace()).thenReturn(workspace);
        when(sessions.requireReadableSession("tenant", "actor", "session")).thenReturn(session);
        when(packages.supported()).thenReturn(true);
        when(harness.supportsSessionExtensions()).thenReturn(true);
        var active = json.createObjectNode().put("kind", "hosted-extension-config").put("phase", "active").put("mode", "apply")
                .put("operationId", java.util.UUID.randomUUID().toString()).put("configRevision", 1).put("previousConfigRevision", 0);
        active.putObject("bundleRef").put("resourceId", "bundle-1").put("kind", "managed-extension-config-bundle")
                .put("schemaVersion", 1).put("byteLength", 0).put("digest", "a".repeat(64));
        active.putNull("previousRecordRef").putNull("error");
        when(records.currentMcpSettings("tenant", "session")).thenReturn(active);
        byte[] bytes = bundleJson.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        when(records.readCommittedResource(anyString(), anyString(), any())).thenReturn(
                new com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.StoredResource(
                        "bundle-1", "managed-extension-config-bundle", 1, bytes.length,
                        org.apache.commons.codec.digest.DigestUtils.sha256Hex(bytes), bytes));
        return new ManagedExtensionManagementService(store, sessions, records, packages, json, harness);
    }

    // 【補足】ext_mixed を 1 件含むバンドル JSON を作る。degradedJson が null なら degradedComponents フィールドを省略する。
    private static String bundleWithDegradation(String degradedJson) {
        return "{\"kind\":\"managed-extension-config-bundle\",\"formatVersion\":1,\"configRevision\":1,\"packages\":[{\"pin\":{\"extensionId\":\"ext_mixed\",\"packageRevision\":1,\"packageDigest\":\""
                + "b".repeat(64) + "\"}" + (degradedJson == null ? "" : ",\"degradedComponents\":" + degradedJson) + "}]}";
    }
}
