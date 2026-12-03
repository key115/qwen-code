package com.alibaba.qwen.code.runtimebroker.service;

import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBindingRegistry.SessionContext;
import org.apache.commons.codec.digest.DigestUtils;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Instant;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: RuntimeDispatchPayloadAdmission.admit() の単体テスト。
// admit() は RuntimeBrokerService（ツール実行をワークスペースへディスパッチする直前）から呼ばれ、
// 「このツール呼び出しペイロードを、このセッションの配置先（外部 Shell レーン／外部ワークスペース等）に
// 送ってよいか」を判定する受付（admission）処理。拒否する場合は、DB 上の PREPARED 状態の実行行を
// executionStatus=not_started / error.type=workspace_tool_unsupported で確定（settlePrepared）してから
// runtime_payload_invalid 例外を投げる。ここでは主に「外部 Shell レーン」での受付・拒否の境界を検証する。
// モックの意図: DB（ToolExecutionRepository）と公開検証器（RuntimePublicationVerifier）をモックにし、
// settlePrepared() が呼ばれたか／呼ばれなかったかで「拒否して行を確定したか」を観測している。
class RuntimeDispatchPayloadAdmissionTest {
    private static final String REFERENCE_PUBLICATION = "pub-1";
    private static final Map<String, Object> REFERENCE =
            Map.of("dispatchMode", "deferred_v3", "publicationId", REFERENCE_PUBLICATION);

    // 【補足】Clock.fixed で時刻を固定し、settlePrepared() に渡る時刻をテストで決定的にしている。
    private final RuntimePublicationVerifier verifier = mock(RuntimePublicationVerifier.class);
    private final ToolExecutionRepository executions = mock(ToolExecutionRepository.class);
    private final RuntimeDispatchPayloadAdmission admission =
            new RuntimeDispatchPayloadAdmission(verifier, executions, Clock.fixed(
                    Instant.parse("2026-11-20T00:00:00Z"), java.time.ZoneOffset.UTC));

    @Test
    void anExplicitForegroundMarkerAdmitsTheShellPayload() {
        // The control plane validates `is_background` as any boolean and keeps
        // the key, so a foreground command may carry an explicit `false`.
        // Judging the key's presence settled a runnable command as
        // workspace_tool_unsupported instead of dispatching it.
        // 制御プレーンでは is_background が真偽値なら受け付け、キーを保持するので、
        // フォアグラウンドコマンドにも false を明示できる。キーの有無で判定していた際は、実行可能な
        // コマンドがディスパッチされず workspace_tool_unsupported で確定していた。
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":false}}";
        var admitted = admission.admit(context(), record(payload), true, payload);
        assertEquals("run_shell_command", admitted.payload().get("toolName"));
        verify(executions, never()).settlePrepared(any(), any(), any());
    }

    // 【補足】is_background=true（バックグラウンド Shell）は外部 Shell レーンでは扱えないため拒否され、
    // 行が not_started / workspace_tool_unsupported で確定されることを、ArgumentCaptor で
    // settlePrepared() に渡された Map を取り出して確認する。
    @Test
    void aBackgroundMarkerRefusesAndSettlesTheRow() {
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":true}}";
        var record = record(payload);
        RuntimeBrokerException refusal = assertThrows(RuntimeBrokerException.class,
                () -> admission.admit(context(), record, true, payload));
        assertEquals("runtime_payload_invalid", refusal.getCode());
        @SuppressWarnings("unchecked")
        ArgumentCaptor<Map<String, Object>> settled = ArgumentCaptor.forClass(Map.class);
        verify(executions).settlePrepared(eq(record), settled.capture(), any(Instant.class));
        assertEquals("not_started", settled.getValue().get("executionStatus"));
        assertEquals("workspace_tool_unsupported",
                ((Map<?, ?>) settled.getValue().get("error")).get("type"));
    }

    @Test
    void aFileCallOnTheExternalShellLaneAdmitsUnderTheFilesArm() {
        // R1-10: the lane advertises read_file/write_file/edit/glob beside
        // the foreground Shell, and the external worker executes them. A
        // non-v3 deferred file payload therefore takes the files arm, never
        // the Shell arm's Tool-v3 requirement; settling it not_started made
        // an advertised tool permanently undeliverable.
        // R1-10。このレーンはフォアグラウンド Shell とともに read_file、write_file、edit、glob
        // を公開し、外部ワーカーが実行する。v3 以外の遅延ファイル要求はファイル処理に進み、Shell 処理の
        // Tool v3 要件は適用されない。not_started で確定すると、公開済みツールを一度も配送できなくなる。
        String payload = "{\"toolName\":\"read_file\",\"input\":{\"file_path\":\"file.txt\"}}";
        var admitted = admission.admit(context(), record(payload, Map.of("dispatchMode", "deferred")),
                false, payload);
        assertEquals("read_file", admitted.payload().get("toolName"));
        verify(executions, never()).settlePrepared(any(), any(), any());
    }

    @Test
    void aShellCallWithoutTheV3MarkerStaysRefusedOnTheExternalShellLane() {
        // The widened files arm must not relax the lane's one Tool v3 rule:
        // a legacy run_shell_command has no capture-channel reservation.
        // ファイル処理の対象を広げても、レーンの Tool v3 に関する規則は緩めない。
        // 従来の run_shell_command にはキャプチャチャネルの予約がない。
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\"}}";
        var record = record(payload, Map.of("dispatchMode", "deferred"));
        RuntimeBrokerException refusal = assertThrows(RuntimeBrokerException.class,
                () -> admission.admit(context(), record, false, payload));
        assertEquals("runtime_payload_invalid", refusal.getCode());
        verify(executions).settlePrepared(eq(record), any(), any(Instant.class));
    }

    @Test
    void aShellPayloadWithoutAPublicationVerifierIsRefused() {
        // The external lane's capture channel is the only thing that makes a
        // foreground Tool v3 Shell observable after admission. A broker with
        // no verifier cannot prove that channel, so the row must settle as
        // unsupported instead of dispatching an unaccountable command.
        // 外部レーンのキャプチャチャネルは、受付後のフォアグラウンド Tool v3 Shell を観測する唯一の手段
        // である。検証器のない Broker はそのチャネルを確認できないので、追跡不能なコマンドを配送せず、
        // 未対応として行を確定する必要がある。
        var unverified = new RuntimeDispatchPayloadAdmission(null, executions, Clock.fixed(
                Instant.parse("2026-11-20T00:00:00Z"), java.time.ZoneOffset.UTC));
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":false}}";
        var record = record(payload);
        RuntimeBrokerException refusal = assertThrows(RuntimeBrokerException.class,
                () -> unverified.admit(context(), record, true, payload));
        assertEquals("runtime_payload_invalid", refusal.getCode());
        verify(executions).settlePrepared(eq(record), any(), any(Instant.class));
    }

    @Test
    void aShellPayloadWithoutAnExternalShellChannelIsRefused() {
        // A verifier that does not publish an external Shell channel is the
        // same absence seen through the verifier seam.
        // 外部 Shell のチャネルを公開しない検証器を介した場合も、同じチャネル不在を観測する。
        var context = context();
        when(verifier.externalShell()).thenReturn(null);
        String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"pwd\",\"is_background\":false}}";
        var record = record(payload);
        RuntimeBrokerException refusal = assertThrows(RuntimeBrokerException.class,
                () -> admission.admit(context, record, true, payload));
        assertEquals("runtime_payload_invalid", refusal.getCode());
        verify(executions).settlePrepared(eq(record), any(), any(Instant.class));
    }

    // 【補足】外部 Shell 能力ダイジェスト（EXTERNAL_SHELL_CAPABILITY_DIGEST）を持つスコープで
    // セッションコンテキストを作るヘルパー。これにより admit() 内で「外部 Shell レーン」と判定される。
    // また verifier.externalShell() が（モックの）公開情報を返すように設定し、既定では
    // 「キャプチャチャネルが存在する」状態にしておく。
    private SessionContext context() {
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.EXTERNAL_SHELL_CAPABILITY_DIGEST, "session");
        var request = new RuntimeProvisionRequest(scope, "harness", "external-workspace", "workspace");
        var binding = mock(RuntimeBindingRecord.class);
        when(binding.getRequest()).thenReturn(request);
        var context = mock(SessionContext.class);
        when(context.binding()).thenReturn(binding);
        when(verifier.externalShell()).thenReturn(
                mock(com.alibaba.qwen.code.runtimebroker.spi.ExternalShellPublication.class));
        return context;
    }

    // 【補足】実行行（ToolExecutionRecord）のモックを作るヘルパー。admit() はペイロードの SHA-256 と
    // 予約済みダイジェスト（getRequestDigest）が一致しないと idempotency 衝突で拒否するため、
    // ここで同じ計算をして一致させている。reference の既定値は Tool v3 の遅延ディスパッチ（deferred_v3）。
    private ToolExecutionRecord record(String payload) {
        return record(payload, REFERENCE);
    }

    private ToolExecutionRecord record(String payload, Map<String, Object> reference) {
        var record = mock(ToolExecutionRecord.class);
        when(record.getRequestDigest()).thenReturn("sha256:" + DigestUtils.sha256Hex(
                payload.getBytes(StandardCharsets.UTF_8)));
        when(record.getReference()).thenReturn(reference);
        return record;
    }
}
