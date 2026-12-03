package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedRuntimeSkills;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionPolicyStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.io.FilterOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.file.Files;
import java.nio.file.OpenOption;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ManagedRuntimeSkillImportService（実行中セッションのワークスペースにある Skill を
// 拡張パッケージとして取り込む機能）の単体テスト。サービスはハーネス（HarnessConnector、エージェント実行側）に
// 次の 3 つのルートで問い合わせる:
//   - candidates: 取り込み候補の Skill 一覧
//   - snapshot:   指定 Skill のスナップショット作成（ソースの digest とバイト数を確定）
//   - archive:    スナップショットのアーカイブ本体を base64 で分割ダウンロード
// 検証の主眼:
//   1. ハーネス側のエラーを API 利用者向けに安全な形へ変換する（内部情報を漏らさない・不正なコードを通さない）
//   2. 失敗時に「ハーネスの再生成（createOrLoad）」や「拡張の適用（applyExtensions）」といった副作用を起こさない
//   3. ダウンロード用の一時ファイルとセマフォ（同時ダウンロード上限 4）の後始末が確実に行われる
class ManagedRuntimeSkillImportServiceTest {
    // 【補足】ハーネスが HTTP エラーで拒否した場合のマッピング規則を検証する（@CsvSource の各行が 1 ケース: ルート, ステータス, コード）。
    //   - 409 かつ既知のコード（skill_source_busy / source_changed / skill_snapshot_unavailable）→ そのまま 409 + 同じコードを返す
    //     （利用者が「再試行すべきか」「ソースが変わったか」を判断できるように）
    //   - それ以外（503・500、または 409 でも想定外のコード INVALID_CODE）→ 503 runtime_skill_import_unavailable にまとめる
    // どの場合もメッセージに "private"（ハーネスの転送詳細や応答本文）を含めない＝内部情報の漏えい防止。
    // また失敗した要求を自動で再実行（replay）しない＝ハーネスの作り直しや拡張適用を呼ばないことも確認する。
    @ParameterizedTest
    @CsvSource({
        "candidates,409,skill_source_busy", "snapshot,409,source_changed", "archive,409,skill_snapshot_unavailable",
        "candidates,503,skill_source_busy", "snapshot,500,source_changed", "archive,409,INVALID_CODE"
    })
    void mapsHarnessRefusalsWithoutReplaying(String route, int status, String code) {
        var fixture = fixture();
        var failure = new HarnessHttpFailure("private transport details", null, status, "private body", Map.of("code", code));
        refuse(fixture, route, failure);
        boolean preserve = status == 409 && !"INVALID_CODE".equals(code);
        assertThatThrownBy(() -> read(fixture, route))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(preserve ? 409 : 503);
                    assertThat(error.getCode()).isEqualTo(preserve ? code : "runtime_skill_import_unavailable");
                    assertThat(error.getMessage()).doesNotContain("private");
                });
        verify(fixture.harness(), never()).createOrLoad(anyString(), anyString(), anyBoolean());
        verify(fixture.harness(), never()).applyExtensions(anyString(), anyString(), anyMap());
    }

    // 【補足】ハーネスに到達できない（HTTP 応答なしの HarnessFailure）場合は、どのルートでも 503 にまとめ、
    // 内部の詳細を漏らさず、ハーネスの作り直し（createOrLoad）で回復を試みたりしないことを検証する。
    @ParameterizedTest
    @org.junit.jupiter.params.provider.ValueSource(strings = {"candidates", "snapshot", "archive"})
    void mapsUnreachableHarnessWithoutLeakingOrReplaying(String route) {
        var fixture = fixture();
        refuse(fixture, route, new HarnessFailure("private transport details", null));
        assertThatThrownBy(() -> read(fixture, route))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> {
                    assertThat(error.getStatus()).isEqualTo(503);
                    assertThat(error.getCode()).isEqualTo("runtime_skill_import_unavailable");
                    assertThat(error.getMessage()).doesNotContain("private");
                });
        verify(fixture.harness(), never()).createOrLoad(anyString(), anyString(), anyBoolean());
    }

    // 【補足】ダウンロード先の一時ファイルの close() が失敗しても、一時ファイルが削除され、セマフォの許可がすべて返却されることを検証する。
    // 手順:
    //   1. mockStatic で Files.newOutputStream を差し替え、作られた一時ファイルのパスを記録しつつ、
    //      最初の 4 回だけ close() で IOException を投げるストリームを返す（CALLS_REAL_METHODS で他の Files メソッドは本物のまま）
    //   2. snapshot を 4 回呼び、毎回 IOException になるが一時ファイルは残っていないことを確認
    //   3. 5 回目は成功する＝同時ダウンロード上限（4）の許可が 1 件も漏れていない
    // 許可が漏れると、close 失敗が 4 回起きた時点でこの機能が恒久的に使えなくなるため重要。
    @Test
    void closeFailuresDeleteDownloadsAndReturnEveryPermit() throws Exception {
        var fixture = fixture();
        var paths = new ArrayList<Path>();
        var closes = new AtomicInteger();
        try (var files = mockStatic(Files.class, CALLS_REAL_METHODS)) {
            files.when(() -> Files.newOutputStream(any(Path.class), any(OpenOption[].class))).thenAnswer(call -> {
                paths.add(call.getArgument(0));
                OutputStream output = (OutputStream) call.callRealMethod();
                return new FilterOutputStream(output) {
                    @Override
                    public void close() throws IOException {
                        super.close();
                        if (closes.getAndIncrement() < 4) {
                            throw new IOException("injected close failure");
                        }
                    }
                };
            });
            for (int attempt = 0; attempt < 4; attempt++) {
                assertThatThrownBy(() -> read(fixture, "snapshot"))
                        .isInstanceOf(IOException.class).hasMessage("injected close failure");
                assertThat(paths).allSatisfy(file -> assertThat(Files.exists(file)).isFalse());
            }
            assertThat(read(fixture, "snapshot").path("inspection").path("fileCount").asInt()).isEqualTo(1);
            assertThat(paths).hasSize(5).allSatisfy(file -> assertThat(Files.exists(file)).isFalse());
        } finally {
            for (Path file : paths) {
                Files.deleteIfExists(file);
            }
        }
    }

    // 【補足】テスト用の組み立て結果（サービス本体・ハーネスのモック・snapshot 要求）をまとめた record（Java 16+ の不変データクラス）。
    private record Fixture(ManagedRuntimeSkillImportService service, HarnessConnector harness,
            ManagedRuntimeSkills.SnapshotRequest request) { }

    // 【補足】正常系の前提をそろえたフィクスチャを作る:
    //   - セッションは対応ツールプロファイル（hosted-workspace-shell/1）でワークスペースあり、拡張管理の権限あり
    //   - ハーネスの snapshot / archive は、要求の operationId をそのまま返し、内容 "immutable Skill source" を 1 チャンクで返す
    //   - packages.preview（パッケージ内容の検査）は fileCount=1 を返す
    private static Fixture fixture() {
        var packages = mock(ManagedExtensionPackageService.class);
        var policy = mock(SessionPolicyStore.class);
        var harness = mock(HarnessConnector.class);
        var session = mock(SessionRecord.class);
        var binding = mock(ContextBinding.class);
        when(session.workspace()).thenReturn(binding);
        when(binding.getWorkspaceId()).thenReturn("workspace");
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        when(policy.requireExtensionManagement("tenant", "actor", "session", null, true)).thenReturn(session);
        when(packages.runtimeSkillImportEnabled()).thenReturn(true);
        when(harness.supportsRuntimeSkillImport()).thenReturn(true);
        byte[] bytes = "immutable Skill source".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(bytes);
        var owner = new ManagedRuntimeSkills.Owner("binding", "1");
        var ownerMap = Map.of("bindingId", "binding", "generation", "1");
        String preparation = "550e8400-e29b-41d4-a716-446655440000";
        when(harness.runtimeSkillSnapshot(eq("tenant"), eq("session"), anyMap())).thenAnswer(call -> {
            Map<?, ?> request = call.getArgument(2);
            return Map.of("sessionId", "session", "owner", ownerMap, "operationId", request.get("operationId"),
                    "preparationId", preparation, "sourceDigest", digest, "byteLength", bytes.length);
        });
        when(harness.runtimeSkillArchive(eq("tenant"), eq("session"), anyMap())).thenAnswer(call -> {
            Map<?, ?> request = call.getArgument(2);
            return Map.of("sessionId", "session", "owner", ownerMap, "operationId", request.get("operationId"),
                    "preparationId", preparation, "offset", 0, "totalBytes", bytes.length, "base64", Base64.getEncoder().encodeToString(bytes));
        });
        var json = new ObjectMapper();
        when(packages.preview(eq("tenant"), eq("actor"), eq("workspace"), anyString(), any(InputStream.class), eq((long) bytes.length)))
                .thenReturn(json.createObjectNode().put("fileCount", 1));
        return new Fixture(new ManagedRuntimeSkillImportService(packages, policy, harness, json), harness,
                new ManagedRuntimeSkills.SnapshotRequest(owner, ".qwen/skills/check", "a".repeat(64),
                        new ManagedExtensionPackages.Target("linux", "any")));
    }

    // 【補足】route に応じて candidates か snapshot を呼ぶ。"archive" はサービス上 snapshot の内部で呼ばれるため snapshot 経由で到達する。
    private static com.fasterxml.jackson.databind.JsonNode read(Fixture fixture, String route) throws IOException {
        return "candidates".equals(route) ? fixture.service().candidates("tenant", "actor", "session")
                : fixture.service().snapshot("tenant", "actor", "session", fixture.request());
    }

    // 【補足】指定ルートのハーネス呼び出しが failure を投げるようにモックを設定する。
    private static void refuse(Fixture fixture, String route, HarnessFailure failure) {
        switch (route) {
            case "candidates" -> doThrow(failure).when(fixture.harness()).runtimeSkillCandidates("tenant", "session");
            case "snapshot" -> doThrow(failure).when(fixture.harness()).runtimeSkillSnapshot(eq("tenant"), eq("session"), anyMap());
            case "archive" -> doThrow(failure).when(fixture.harness()).runtimeSkillArchive(eq("tenant"), eq("session"), anyMap());
            default -> throw new IllegalArgumentException(route);
        }
    }

    // 【補足】snapshot の正常系: ハーネスから正しい owner（バインディング ID と世代）・offset 0 でアーカイブを取得し、
    // 取得したバイト列をそのまま preview（検査）に渡すこと、結果に検査結果とソース digest が含まれることを検証する。
    // snapshot はあくまで「プレビュー」なので、パッケージの公開や拡張の適用（applyExtensions）、ハーネスの再生成は行わない。
    @Test
    void snapshotDownloadsExactOwnerBytesAndPreviewsWithoutPublishingOrApplying() throws Exception {
        var packages = mock(ManagedExtensionPackageService.class);
        var policy = mock(SessionPolicyStore.class);
        var harness = mock(HarnessConnector.class);
        var session = mock(SessionRecord.class);
        var binding = mock(ContextBinding.class);
        when(session.workspace()).thenReturn(binding);
        when(binding.getWorkspaceId()).thenReturn("workspace");
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        when(policy.requireExtensionManagement("tenant", "actor", "session", null, true)).thenReturn(session);
        when(packages.runtimeSkillImportEnabled()).thenReturn(true);
        when(harness.supportsRuntimeSkillImport()).thenReturn(true);
        byte[] bytes = "immutable Skill source".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        String digest = DigestUtils.sha256Hex(bytes);
        var owner = new ManagedRuntimeSkills.Owner("binding", "1");
        var ownerMap = Map.of("bindingId", "binding", "generation", "1");
        String preparation = "550e8400-e29b-41d4-a716-446655440000";
        when(harness.runtimeSkillSnapshot(eq("tenant"), eq("session"), anyMap())).thenAnswer(call -> {
            Map<?, ?> request = call.getArgument(2);
            return Map.of("sessionId", "session", "owner", ownerMap, "operationId", request.get("operationId"),
                    "preparationId", preparation, "sourceDigest", digest, "byteLength", bytes.length);
        });
        when(harness.runtimeSkillArchive(eq("tenant"), eq("session"), anyMap())).thenAnswer(call -> {
            Map<?, ?> request = call.getArgument(2);
            assertThat(request.get("owner")).isEqualTo(ownerMap);
            assertThat(request.get("offset")).isEqualTo(0L);
            return Map.of("sessionId", "session", "owner", ownerMap, "operationId", request.get("operationId"),
                    "preparationId", preparation, "offset", 0, "totalBytes", bytes.length, "base64", Base64.getEncoder().encodeToString(bytes));
        });
        var json = new ObjectMapper();
        var inspection = json.createObjectNode().put("fileCount", 1);
        when(packages.preview(eq("tenant"), eq("actor"), eq("workspace"), anyString(), any(InputStream.class), eq((long) bytes.length)))
                .thenAnswer(call -> {
                    InputStream input = call.getArgument(4);
                    assertThat(input.readAllBytes()).isEqualTo(bytes);
                    return inspection;
                });
        var service = new ManagedRuntimeSkillImportService(packages, policy, harness, json);
        var target = new ManagedExtensionPackages.Target("linux", "any");
        var result = service.snapshot("tenant", "actor", "session", new ManagedRuntimeSkills.SnapshotRequest(owner,
                ".qwen/skills/check", "a".repeat(64), target));
        assertThat(result.path("inspection")).isEqualTo(inspection);
        assertThat(result.path("sourceDigest").asText()).isEqualTo(digest);
        verify(harness, never()).applyExtensions(anyString(), anyString(), anyMap());
        verify(harness, never()).createOrLoad(anyString(), anyString(), anyBoolean());
    }

    // 【補足】ワークスペースや対応ツールプロファイルを持たないセッションは、ランタイムに問い合わせる前に
    // 409 unsupported_feature で拒否する（不要なハーネス通信を発生させない）。
    @Test
    void rejectsUnsupportedSessionBeforeQueryingAnyRuntime() {
        var policy = mock(SessionPolicyStore.class);
        var packages = mock(ManagedExtensionPackageService.class);
        var harness = mock(HarnessConnector.class);
        var session = mock(SessionRecord.class);
        when(policy.requireExtensionManagement("tenant", "actor", "session", null, true)).thenReturn(session);
        var service = new ManagedRuntimeSkillImportService(packages, policy, harness, new ObjectMapper());
        assertThatThrownBy(() -> service.candidates("tenant", "actor", "session"))
                .isInstanceOfSatisfying(ManagedAgentException.class, error -> assertThat(error.getCode()).isEqualTo("unsupported_feature"));
        verify(harness, never()).runtimeSkillCandidates(anyString(), anyString());
    }
}
