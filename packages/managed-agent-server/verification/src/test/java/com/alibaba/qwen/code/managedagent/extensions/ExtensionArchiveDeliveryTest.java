package com.alibaba.qwen.code.managedagent.extensions;

import com.alibaba.qwen.code.managedagent.api.ManagedExtensionPackageController;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionArchives;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.workspace.runtime.ManagedRuntimeCoordinator;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.RETURNS_DEEP_STUBS;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: 拡張パッケージ（Extension）のアーカイブファイルを「実際の配信が終わるまで消さない」ことを検証するテスト。
// 拡張アーカイブは ExtensionArchives.Archive（一時ファイル + close 時の削除処理を持つリース）として扱われる。
// 検証対象は 2 経路:
//   1. ワーカーへの非同期アップロード（ManagedRuntimeCoordinator.configureExtensions() が登録する ExtensionPreparation）
//   2. HTTP ダウンロード（ManagedExtensionPackageController.archive() のストリーミングレスポンス）
// どちらも「早すぎる削除（アップロード中にファイルが消える）」と「削除漏れ（一時ファイルがディスクに残り続ける）」の両方を防ぐのが目的。
class ExtensionArchiveDeliveryTest {
    // 【補足】テスト共通のピン（拡張 ID・リビジョン・SHA-256 ダイジェストで特定のパッケージ版を固定する値）と、
    // そのパッケージ記述子（マニフェスト + アーカイブサイズ 3 バイト）。
    private final ManagedExtensionPackages.Pin pin = new ManagedExtensionPackages.Pin("ext_source", 1, "a".repeat(64), null);
    private final ManagedExtensionPackages.Package descriptor = new ManagedExtensionPackages.Package(pin,
            new ManagedExtensionPackages.Manifest(1, 1, "source", "1", new ManagedExtensionPackages.Target("linux", "any"), List.of("skills")), 3);

    // 【補足】非同期アップロード中はアーカイブの一時ファイルが残り、アップロードが「実際に」終わった時点で削除されることを検証する。
    // outcome ごとの期待:
    //   - success: アップロード成功 → ファイル削除
    //   - failure: アップロード失敗 → 呼び出し側の Future も例外完了し、ファイルは削除
    //   - consumer-cancelled: 呼び出し側が Future を cancel しても、裏で走るアップロードが終わるまでファイルは消さない
    //     （cancel 時点で消すと、まだ転送中のファイルを読めなくなるため）
    // @ParameterizedTest + @ValueSource は JUnit 5 の機能で、同じテストを文字列ごとに 3 回実行する。
    @ParameterizedTest
    @ValueSource(strings = {"success", "failure", "consumer-cancelled"})
    void asynchronousUploadRetainsTheFileUntilActualDeliverySettles(String outcome) throws Exception {
        // 【補足】transport に登録される ExtensionPreparation（拡張準備コールバック）を横取りして保存し、後でテストから直接呼ぶ。
        var transport = mock(WorkspacePhysicalTransport.class);
        var preparation = new AtomicReference<WorkspacePhysicalTransport.ExtensionPreparation>();
        doAnswer(call -> {
            preparation.set(call.getArgument(0));
            return null;
        }).when(transport).configureExtensionPreparation(any());
        var bindings = mock(RuntimeBindingRepository.class);
        // 【補足】RETURNS_DEEP_STUBS は getRequest().getScope().getTenantId() のような連鎖呼び出しを自動でモック化する Mockito の設定。
        // READY 状態のランタイムバインディング（セッションとワーカーの割り当て）を用意する。
        var binding = mock(RuntimeBindingRecord.class, RETURNS_DEEP_STUBS);
        when(binding.getBindingId()).thenReturn("binding");
        when(binding.getState()).thenReturn(RuntimeBindingRecord.State.READY);
        when(binding.getRequest().getScope().getTenantId()).thenReturn("tenant");
        when(binding.getRequest().getScope().getWorkspaceId()).thenReturn("workspace");
        when(binding.getRequest().getScope().getIsolationClass()).thenReturn("session");
        when(binding.getRequest().getIsolationKey()).thenReturn("session");
        when(binding.getLease()).thenReturn(new RuntimeLease("runtime", URI.create("http://localhost:1"), "token", "lease", 1));
        // 【補足】上はワーカーへの接続情報（リース）のダミー。実際には接続しないので到達不能な URL でよい。
        when(bindings.findById("binding")).thenReturn(binding);
        var sessions = mock(SessionQueryStore.class);
        var session = mock(SessionRecord.class);
        var context = mock(ContextBinding.class);
        when(context.getWorkspaceId()).thenReturn("workspace");
        when(session.workspace()).thenReturn(context);
        when(session.toolProfile()).thenReturn("hosted-workspace-shell/1");
        when(sessions.requireSession("tenant", "session")).thenReturn(session);
        // 【補足】3 バイトの一時ファイルをアーカイブとして用意し、リースの close() でそのファイルを削除するようにする。
        // 「ファイルが存在するか」で、リースが閉じられた（＝削除された）タイミングを観測する。
        var packages = mock(ExtensionPackages.class);
        Path file = Files.createTempFile("extension-delivery-test-", ".archive");
        Files.write(file, new byte[] {1, 2, 3});
        var lease = new ExtensionArchives.Archive(file, () -> {
            try {
                Files.deleteIfExists(file);
            } catch (IOException error) {
                throw new java.io.UncheckedIOException(error);
            }
        });
        when(packages.resolvePin("tenant", "workspace", pin)).thenReturn(new ExtensionPackages.ResolvedPackage(descriptor, lease, Map.of()));
        // 【補足】アップロード結果の Future をテスト側で保持し、complete / completeExceptionally で完了タイミングを制御する。
        var upload = new CompletableFuture<Map<String, Object>>();
        when(transport.installExtensionPackage(eq(binding), eq(pin.packageDigest()), eq(file))).thenReturn(upload);
        var coordinator = new ManagedRuntimeCoordinator(null, sessions, null, null, null, null, bindings, transport);
        coordinator.configureExtensions(packages);
        try {
            // 【補足】セッション設定の "extensions" に上のピンを指定して準備処理を呼ぶ。アップロード未完了なので、
            // この時点ではファイルが残り、delivered（呼び出し側の Future）も未完了であるべき。
            var delivered = preparation.get().prepare(binding, "session", Map.of("extensions",
                    List.of(Map.of("extensionId", pin.extensionId(), "packageRevision", pin.packageRevision(), "packageDigest", pin.packageDigest())))).toCompletableFuture();
            assertThat(Files.exists(file)).isTrue();
            assertThat(delivered.isDone()).isFalse();
            if ("consumer-cancelled".equals(outcome)) {
                delivered.cancel(false);
                assertThat(Files.exists(file)).isTrue();
                assertThat(upload.isDone()).isFalse();
            }
            if ("failure".equals(outcome)) {
                upload.completeExceptionally(new IOException("upload failed"));
                assertThat(delivered.isCompletedExceptionally()).isTrue();
            } else {
                upload.complete(Map.of());
            }
            // 【補足】どの outcome でも、アップロードが決着した後は一時ファイルが削除されている（削除漏れがない）こと。
            assertThat(Files.exists(file)).isFalse();
        } finally {
            // 【補足】後始末。既に完了済みの Future に対する completeExceptionally や二重 close は無害（何もしない）。
            upload.completeExceptionally(new IOException("test cleanup"));
            lease.close();
        }
    }

    // 【補足】HTTP ダウンロード経路の検証:
    //   1. controller.archive() を呼んだ時点ではまだアーカイブを取得しない（遅延取得 / lazy）。
    //      ボディを書き出すまで一時ファイルを作らないことで、使われないレスポンスでリソースを無駄に確保しない。
    //   2. ボディ書き出し中にクライアントが切断（OutputStream が IOException）しても、アーカイブのリースが閉じられ
    //      一時ファイルが削除されること（切断のたびに一時ファイルが漏れるのを防ぐ）。
    @Test
    void disconnectedHttpStreamClosesItsLazilyAcquiredArchive() throws Exception {
        var service = mock(ManagedExtensionPackageService.class);
        when(service.get("tenant", "actor", "workspace", pin.extensionId(), 1, pin.packageDigest())).thenReturn(descriptor);
        var controller = new ManagedExtensionPackageController(service);
        var response = controller.archive(new TenantContext("tenant", "actor"), "workspace", pin.extensionId(), 1, pin.packageDigest());
        verify(service, never()).archive(any(), any(), any(), any(), org.mockito.ArgumentMatchers.anyLong(), any());
        Path file = Files.createTempFile("extension-http-test-", ".archive");
        Files.write(file, new byte[] {1, 2, 3});
        var lease = new ExtensionArchives.Archive(file, () -> {
            try {
                Files.deleteIfExists(file);
            } catch (IOException error) {
                throw new java.io.UncheckedIOException(error);
            }
        });
        when(service.archive("tenant", "actor", "workspace", pin.extensionId(), 1, pin.packageDigest())).thenReturn(lease);
        try {
            // 【補足】write のたびに例外を投げる OutputStream で「クライアント切断」を再現する。
            assertThatThrownBy(() -> response.getBody().writeTo(new java.io.OutputStream() {
                @Override public void write(int value) throws IOException { throw new IOException("client disconnected"); }
            })).isInstanceOf(IOException.class);
            assertThat(Files.exists(file)).isFalse();
        } finally {
            lease.close();
        }
    }
}
