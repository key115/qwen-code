package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.DaemonProtocolException;
import com.alibaba.qwen.code.daemon.DaemonTransportException;
import com.alibaba.qwen.code.daemon.HostedHarnessGenerationException;
import com.alibaba.qwen.code.daemon.HostedHarnessStreamIdleException;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessGenerationFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessProtocolFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessStreamIdleFailure;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessTransportFailure;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
import java.time.Duration;
import java.util.Map;
import java.util.concurrent.CompletionException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: SDK 境界（SdkHarnessBoundary / HarnessSdkValues）の単体テスト。
// ハーネスとの通信には外部 SDK（HostedHarnessClient 等）を使うが、SDK の例外型（DaemonHttpException など）を
// コントロールプレーン全体に広げると SDK への依存が漏れるため、境界でプロジェクト独自の例外型
// （HarnessHttpFailure / HarnessTransportFailure / HarnessProtocolFailure など）に変換する。
// 検証の主眼: 変換しても情報（HTTP ステータス・本文・エラーコード・原因 cause・抑制例外 suppressed）が失われないこと、
// 遅延実行（ストリーム読み取り・CompletionException）で後から起きた失敗も変換されること、
// 無関係な例外・Error は変換せずそのまま通すこと。
// SDK の例外クラスはコンストラクターが非公開のため、sdk() ヘルパーでリフレクションを使って生成する。
class HarnessSdkValuesTest {
    // 【補足】接続喪失（HarnessAttachmentLostFailure）は呼び出し元が回復処理をするための合図なので、境界で別の例外に
    // 包み直さず同じインスタンスのまま通すこと（原因には変換済みの HarnessHttpFailure が入る）。
    @Test
    void attachmentRecoverySignalSurvivesTheSdkBoundary() throws Exception {
        var refused = sdk(DaemonHttpException.class, new Class<?>[] {String.class, int.class, String.class},
                "submit", 404, "{\"code\":\"hosted_session_not_found\"}");
        var lost = new HarnessAttachmentLostFailure(HarnessSdkValues.runtime(refused));
        var delegate = mock(HarnessConnector.class);
        when(delegate.submit("tenant", "session", "prompt", java.util.List.of(), "digest")).thenThrow(lost);
        assertThatThrownBy(() -> new SdkHarnessBoundary(delegate).submit("tenant", "session", "prompt",
                java.util.List.of(), "digest")).isSameAs(lost)
                .hasCauseInstanceOf(HarnessHttpFailure.class);
    }

    // 【補足】機能判定のメソッドは境界がそのまま委譲先に転送する（以下 2 件も同様）。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void boundaryForwardsModelConfigurationCapability(boolean supported) {
        var delegate = mock(HarnessConnector.class);
        when(delegate.supportsModelConfiguration()).thenReturn(supported);
        assertThat(new SdkHarnessBoundary(delegate).supportsModelConfiguration()).isEqualTo(supported);
        verify(delegate).supportsModelConfiguration();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void boundaryForwardsPersonalMemoryCapability(boolean supported) {
        var delegate = mock(HarnessConnector.class);
        when(delegate.supportsPersonalMemory()).thenReturn(supported);
        assertThat(new SdkHarnessBoundary(delegate).supportsPersonalMemory()).isEqualTo(supported);
        verify(delegate).supportsPersonalMemory();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void boundaryForwardsSavedLifecycleCapability(boolean supported) {
        var delegate = mock(HarnessConnector.class);
        when(delegate.supportsSavedLifecycle("hosted-workspace-external-files/1")).thenReturn(supported);
        assertThat(new SdkHarnessBoundary(delegate).supportsSavedLifecycle("hosted-workspace-external-files/1"))
                .isEqualTo(supported);
        verify(delegate).supportsSavedLifecycle("hosted-workspace-external-files/1");
    }

    // 【補足】HTTP エラーの変換で、ステータス・応答本文・エラーコード・本文の任意フィールド・メッセージ・原因がすべて保たれる。
    @Test
    void httpStatusBodyFieldsAndTransportCauseSurviveTheBoundary() throws Exception {
        var cause = new IOException("disconnected");
        var http = sdk(DaemonHttpException.class, new Class<?>[] {String.class, int.class, String.class},
                "create", 409, "{\"code\":\"generation_changed\",\"detail\":\"stale\"}");
        http.initCause(cause);
        var mapped = (HarnessHttpFailure) HarnessSdkValues.failure(http);
        assertThat(mapped.getStatusCode()).isEqualTo(409);
        assertThat(mapped.getResponseBody()).isEqualTo(http.getResponseBody());
        assertThat(mapped.getErrorCode()).isEqualTo("generation_changed");
        assertThat(mapped.getBodyField("detail")).isEqualTo("stale");
        assertThat(mapped).hasMessage(http.getMessage()).hasCause(cause);
    }

    // 【補足】CompletionException（非同期処理の失敗の包み）の中の SDK 例外や、抑制例外（suppressed）として付いた SDK 例外も
    // 変換されること。外側が無関係な例外でも、原因に SDK 例外があれば HarnessFailure に包み直す。
    @Test
    void deferredFailuresAndSuppressedSdkFailuresAreConverted() throws Exception {
        var protocol = sdk(DaemonProtocolException.class, new Class<?>[] {String.class}, "malformed");
        var transport = sdk(DaemonTransportException.class, new Class<?>[] {String.class}, "disconnected");
        var deferred = new CompletionException(protocol);
        deferred.addSuppressed(transport);
        Throwable mapped = HarnessSdkValues.failure(deferred);
        assertThat(mapped).isInstanceOf(CompletionException.class).hasCauseInstanceOf(HarnessProtocolFailure.class);
        assertThat(mapped.getSuppressed()).hasSize(1);
        assertThat(mapped.getSuppressed()[0]).isInstanceOf(HarnessTransportFailure.class);
        assertThat(HarnessSdkValues.failure(new IllegalStateException("outer", protocol)))
                .isInstanceOf(HarnessFailure.class).hasCauseInstanceOf(HarnessProtocolFailure.class);
    }

    // 【補足】世代不一致（期待した bootId と実際の bootId が違う＝ワーカーが再起動した）の例外は、両 bootId とコードを保って変換。
    // 無関係な例外は同じインスタンスのまま返し、null の回復情報は null のまま。
    @Test
    void generationIdentityAndUnrelatedFailuresKeepTheirMeaning() throws Exception {
        var generation = sdk(HostedHarnessGenerationException.class,
                new Class<?>[] {String.class, String.class}, "before", "after");
        var mapped = (HarnessGenerationFailure) HarnessSdkValues.failure(generation);
        assertThat(mapped.getExpectedBootId()).isEqualTo("before");
        assertThat(mapped.getActualBootId()).isEqualTo("after");
        assertThat(mapped.getCode()).isEqualTo(generation.getCode());
        var unrelated = new IllegalArgumentException("invalid");
        assertThat(HarnessSdkValues.failure(unrelated)).isSameAs(unrelated);
        assertThat(HarnessSdkValues.recovery(null)).isNull();
    }

    // 【補足】イベントストリームが一定時間（45 秒）無音だった例外は、HarnessStreamIdleFailure（転送失敗の一種）に変換し、
    // 無音タイムアウトの長さを保持する。ストリームは作成後に遅延して読まれるため、next() 時点の失敗も変換対象。
    // observe=true は観測用ストリーム（observeStream）、false は通常ストリーム（stream）。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void streamIdleFailuresKeepTheirTypedReasonAndBoundOnDeferredReads(boolean observe) throws Exception {
        var idle = sdk(HostedHarnessStreamIdleException.class,
                new Class<?>[] {Duration.class, Throwable.class}, Duration.ofSeconds(45),
                new IOException("silent stream"));
        var delegate = mock(HarnessConnector.class);
        var source = mock(HarnessConnector.SourceStream.class);
        if (observe) {
            when(delegate.observeStream("tenant", "session", "boot", 7L, "epoch")).thenReturn(source);
        } else {
            when(delegate.stream("tenant", "session", 7L, "epoch")).thenReturn(source);
        }
        when(source.next()).thenThrow(idle);
        var boundary = new SdkHarnessBoundary(delegate);
        var stream = observe ? boundary.observeStream("tenant", "session", "boot", 7L, "epoch")
                : boundary.stream("tenant", "session", 7L, "epoch");

        assertThatThrownBy(stream::next).isInstanceOfSatisfying(HarnessStreamIdleFailure.class, failure -> {
            assertThat(failure).isInstanceOf(HarnessTransportFailure.class)
                    .hasMessage(idle.getMessage()).hasCause(idle.getCause());
            assertThat(failure.getIdleTimeout()).isEqualTo(Duration.ofSeconds(45));
        });
    }

    // 【補足】成功時は委譲先の戻り値を同じインスタンスで返し、即座に投げられた SDK 例外（HTTP・転送）は変換して投げる。
    @Test
    void boundaryPreservesResultsAndMapsImmediateFailures() throws Exception {
        var delegate = mock(HarnessConnector.class);
        var boundary = new SdkHarnessBoundary(delegate);
        Map<String, Object> body = Map.of("message", "hello");
        Map<String, Object> result = Map.of("state", "done");
        when(delegate.runMessageOperation("tenant", "session", body)).thenReturn(result);
        assertThat(boundary.runMessageOperation("tenant", "session", body)).isSameAs(result);
        verify(delegate).runMessageOperation("tenant", "session", body);

        var http = sdk(DaemonHttpException.class, new Class<?>[] {String.class, int.class, String.class},
                "drain", 503, "{\"code\":\"unavailable\"}");
        when(delegate.drainInstance("instance", "operation")).thenThrow(http);
        assertThatThrownBy(() -> boundary.drainInstance("instance", "operation"))
                .isInstanceOfSatisfying(HarnessHttpFailure.class, failure -> {
                    assertThat(failure.getStatusCode()).isEqualTo(503);
                    assertThat(failure.getErrorCode()).isEqualTo("unavailable");
                });
        var transport = sdk(DaemonTransportException.class, new Class<?>[] {String.class}, "disconnected");
        doThrow(transport).when(delegate).cancel("tenant", "session");
        assertThatThrownBy(() -> boundary.cancel("tenant", "session"))
                .isInstanceOf(HarnessTransportFailure.class).hasMessage("disconnected");
        verify(delegate).cancel("tenant", "session");
    }

    // 【補足】コンテキスト圧縮の準備（prepare）は送信を遅延したまま返す（この時点で submit を呼ばない）。
    // 後で submit したときの失敗（CompletionException 内の SDK 例外）も変換される。
    @Test
    void compressionSubmissionStaysDeferredAndMapsLaterFailures() throws Exception {
        var delegate = mock(HarnessConnector.class);
        var submission = mock(HarnessConnector.ContextCompressionSubmission.class);
        Map<String, Object> body = Map.of("operationId", "operation");
        when(delegate.prepareContextCompression("tenant", "session", body)).thenReturn(submission);
        var prepared = new SdkHarnessBoundary(delegate).prepareContextCompression("tenant", "session", body);
        verifyNoInteractions(submission);
        var transport = sdk(DaemonTransportException.class, new Class<?>[] {String.class}, "disconnected");
        when(submission.submit()).thenThrow(new CompletionException(transport));
        assertThatThrownBy(prepared::submit).isInstanceOf(CompletionException.class)
                .hasCauseInstanceOf(HarnessTransportFailure.class);
        verify(submission).submit();
    }

    // 【補足】ストリーム作成時点では元ストリームに触れず（遅延）、その後の next / eventEpoch / recoveryBlocked / close の
    // 各操作で起きた SDK 例外がすべて HarnessTransportFailure に変換されることを検証する。
    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void streamReadsAndCloseMapFailuresAfterCreation(boolean observe) throws Exception {
        var delegate = mock(HarnessConnector.class);
        var source = mock(HarnessConnector.SourceStream.class);
        if (observe) {
            when(delegate.observeStream("tenant", "session", "boot", 7L, "epoch")).thenReturn(source);
        } else {
            when(delegate.stream("tenant", "session", 7L, "epoch")).thenReturn(source);
        }
        var boundary = new SdkHarnessBoundary(delegate);
        var stream = observe ? boundary.observeStream("tenant", "session", "boot", 7L, "epoch")
                : boundary.stream("tenant", "session", 7L, "epoch");
        verifyNoInteractions(source);
        var event = new HarnessConnector.SourceEvent(8L, "message", "hello", "prompt", Map.of());
        var transport = sdk(DaemonTransportException.class, new Class<?>[] {String.class}, "disconnected");
        when(source.next()).thenReturn(event).thenThrow(transport);
        when(source.eventEpoch()).thenReturn("epoch").thenThrow(transport);
        when(source.recoveryBlocked(7L)).thenReturn(true).thenThrow(transport);
        doThrow(transport).when(source).close();
        assertThat(stream.next()).isSameAs(event);
        assertThat(stream.eventEpoch()).isEqualTo("epoch");
        assertThat(stream.recoveryBlocked(7L)).isTrue();
        assertThatThrownBy(stream::next).isInstanceOf(HarnessTransportFailure.class);
        assertThatThrownBy(stream::eventEpoch).isInstanceOf(HarnessTransportFailure.class);
        assertThatThrownBy(() -> stream.recoveryBlocked(7L)).isInstanceOf(HarnessTransportFailure.class);
        assertThatThrownBy(stream::close).isInstanceOf(HarnessTransportFailure.class);
        verify(source).close();
    }

    // 【補足】SDK と無関係な実行時例外や Error（AssertionError など）は変換せず、そのまま投げる。
    @Test
    void boundaryKeepsUnrelatedFailuresAndErrorsUnchanged() {
        var delegate = mock(HarnessConnector.class);
        var boundary = new SdkHarnessBoundary(delegate);
        var invalid = new IllegalArgumentException("invalid");
        var fatal = new AssertionError("fatal");
        when(delegate.isAvailable()).thenThrow(invalid).thenThrow(fatal);
        assertThatThrownBy(boundary::isAvailable).isSameAs(invalid);
        assertThatThrownBy(boundary::isAvailable).isSameAs(fatal);
    }

    // 【補足】SDK の例外クラスを、非公開コンストラクターをリフレクションで呼び出して生成するヘルパー。
    private static <T extends Throwable> T sdk(Class<T> type, Class<?>[] parameters, Object... arguments) throws Exception {
        var constructor = type.getDeclaredConstructor(parameters);
        constructor.setAccessible(true);
        return constructor.newInstance(arguments);
    }
}
