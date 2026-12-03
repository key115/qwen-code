package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedExtensionRecordStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.mockito.ArgumentCaptor;

import java.time.Clock;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ExecutorService;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: ContextCompressionCoordinator（control-plane/.../session/ContextCompressionCoordinator.java）
// の単体テスト。ContextCompressionCoordinator は「コンテキスト圧縮（context compression: 会話履歴を要約して
// LLM のコンテキストウィンドウを空ける処理）」の要求を Harness へ送り、その結果を DB の操作レコードに確定させる。
// 最大の設計方針は「一度 Harness に送った（かもしれない）要求は盲目的に再送しない」こと。
// 送信済みかどうかは操作レコードの admissionStage（受付段階）で表す:
//   - JAVA_DURABLE      : Java 側の DB に保存しただけで、まだ Harness に送っていない
//   - HARNESS_SUBMITTED : 送信を試みた（届いたかは不明）
//   - HARNESS_ACCEPTED  : Harness が受け付けた
// 結果の根拠（evidence）は Harness が書き込む「ネイティブ記録」（records.findRecord() で読む JSON。
// phase=candidate なら処理中、phase=settled なら確定）から取る。
// 各テストは Fixture でモックを組み立て、dispatch() 後に store/harness のどのメソッドが呼ばれたかを検証する。
class ContextCompressionCoordinatorTest {
    // 【補足】送信を試みた（HARNESS_SUBMITTED）がネイティブ記録がまだ無い場合、再送せずに待つことを検証する。
    // 届いていたのに再送すると圧縮が二重に走るため。期待値: runContextCompression は呼ばれず、
    // awaitContextCompression(accepted=false, blocked=null) で「根拠待ち」として後で再確認する。
    @Test
    void submittedWithoutNativeEvidenceNeverResends() {
        var fixture = new Fixture("HARNESS_SUBMITTED");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.harness, never()).runContextCompression(anyString(), anyString(), any());
        verify(fixture.store).awaitContextCompression(eq(fixture.operation), anyString(), eq(false), eq(null), anyLong());
    }

    // 【補足】受付済み（HARNESS_ACCEPTED）の作業は、再送ではなく readContextCompression()（状態の読み取り）で
    // 再開し、確定はネイティブ記録の結果だけから行うことを検証する。
    // findRecord は 1 回目 candidate（処理中）、2 回目 settled（compressed, revision=42）を返すようにしてある。
    // readContextCompression の戻り値はわざと "failed" にしており、これを信用せず
    // ネイティブ記録の "compressed" / 42 で確定することを確かめている（Harness の HTTP 応答より永続記録を優先）。
    @Test
    void acceptedWorkIsResumedByReadAndSettlesOnlyFromItsNativeOutcome() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var json = new ObjectMapper();
        var candidate = json.readTree("{\"phase\":\"candidate\"}");
        var terminal = json.readTree("{\"phase\":\"settled\",\"outcome\":\"compressed\",\"compactionRevision\":42,\"failureCode\":null}");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(candidate), Optional.of(terminal));
        when(fixture.harness.readContextCompression("tenant", "session", "operation"))
                .thenReturn(Map.of("status", "failed", "failureCode", "untrusted_reply"));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.harness, never()).runContextCompression(anyString(), anyString(), any());
        verify(fixture.harness).readContextCompression("tenant", "session", "operation");
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(), eq("compressed"), eq(42L), eq(null));
    }

    // 【補足】送信前の準備（prepareContextCompression）が失敗した場合を検証する。まだ何も送っていないので、
    // 「送信済み（受付不明）」の印（markContextCompressionSubmitted）を付けてはならない。
    // 付けてしまうと、以後「届いたかもしれない」と扱われて再送も失敗確定もできず宙に浮く。
    // 期待値: 送信も印付けもせず、retryContextCompressionPreparation で準備をやり直す予約をする。
    @Test
    void localPreparationFailureDoesNotBecomeUnknownWireAcceptance() {
        var fixture = new Fixture("JAVA_DURABLE");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(fixture.harness.prepareContextCompression(anyString(), anyString(), any()))
                .thenThrow(new IllegalStateException("attachment temporarily unavailable"));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store, never()).markContextCompressionSubmitted(any(), anyString());
        verify(fixture.harness, never()).runContextCompression(anyString(), anyString(), any());
        verify(fixture.store).retryContextCompressionPreparation(eq(fixture.operation), anyString(), anyLong());
    }

    // 【補足】準備段階で ManagedAgentException（コード付きの拒否）が返った場合の分岐を検証する。
    // @ParameterizedTest + @CsvSource は、CSV の各行を引数にして同じテストを繰り返す JUnit 5 の仕組み。
    //   - 409 harness_placement_released : セッションの配置が解放され、処理権の再取得待ち → 再試行（fails=false）
    //   - 503 harness_pool_unavailable / 409 session_scope_conflict : それ以外の拒否 → コードを付けて失敗確定（fails=true）
    // 一時的な解放状態だけを再試行し、他は無限に再試行しないことを保証する。
    @ParameterizedTest
    @CsvSource({"409,harness_placement_released,false", "503,harness_pool_unavailable,true",
            "409,session_scope_conflict,true"})
    void aReleasedSessionAwaitingItsClaimRetriesWhileOtherRefusalsFail(int status, String code, boolean fails) {
        var fixture = new Fixture("JAVA_DURABLE");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(fixture.harness.prepareContextCompression(anyString(), anyString(), any()))
                .thenThrow(new ManagedAgentException(status, code, "refused"));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        if (fails) {
            verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(), eq("failed"),
                    eq(null), eq(code));
            verify(fixture.store, never()).retryContextCompressionPreparation(any(), anyString(), anyLong());
        } else {
            verify(fixture.store).retryContextCompressionPreparation(eq(fixture.operation), anyString(), anyLong());
            verify(fixture.store, never()).settleContextCompression(any(), anyString(), anyString(), any(), any());
        }
    }

    // 【補足】ネイティブ記録の run.state が recovery_blocked（Harness 側で復旧が止まっている）の場合、
    // 受付済み（accepted=true）のまま context_compression_recovery_blocked という理由付きで待機状態にすることを検証する。
    // 失敗にも完了にもせず、利用者や運用者から「ブロック中」と見えるようにするため。
    @Test
    void nativeRecoveryBlockRemainsVisibleAsAcceptedRecoveryBlocked() throws Exception {
        var fixture = new Fixture("HARNESS_ACCEPTED");
        var blocked = new ObjectMapper().readTree("{\"phase\":\"candidate\",\"run\":{\"state\":\"recovery_blocked\"}}");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.of(blocked));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store).awaitContextCompression(eq(fixture.operation), anyString(), eq(true),
                eq("context_compression_recovery_blocked"), anyLong());
    }

    // 【補足】実送信（runContextCompression）が 409 session_context_busy（セッションが別処理中）という
    // 確定的な 4xx 拒否を返した場合を検証する。HarnessHttpFailure は Mockito でモック化して
    // ステータスとエラーコードだけを返させている。
    // 期待値: その拒否コードで失敗確定し、awaitContextCompression（待機）には入らない。
    // 待機に入ると、圧縮中に他の処理を止める「バリア（barrier）」が解除されず、セッションが詰まる。
    @Test
    void aDefinitiveBusyRefusalFailsTheOperationAndReleasesItsBarrier() {
        var fixture = new Fixture("JAVA_DURABLE");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(fixture.store.markContextCompressionSubmitted(eq(fixture.operation), anyString())).thenReturn(true);
        when(fixture.store.contextCompressionRequest("tenant", "session", "operation")).thenReturn(Map.of());
        var refusal = mock(com.alibaba.qwen.code.managedagent.harness.contracts.HarnessHttpFailure.class);
        when(refusal.getStatusCode()).thenReturn(409);
        when(refusal.getErrorCode()).thenReturn("session_context_busy");
        when(fixture.harness.runContextCompression(eq("tenant"), eq("session"), any())).thenThrow(refusal);
        fixture.coordinator.dispatch("tenant", "session", "operation");
        verify(fixture.store).settleContextCompression(eq(fixture.operation), anyString(), eq("failed"),
                eq(null), eq("session_context_busy"));
        verify(fixture.store, never()).awaitContextCompression(any(), anyString(), anyBoolean(), any(), anyLong());
    }

    // 【補足】新規の要求では「送信済みの印を DB に永続化する → その後で実際に送る」という順序を検証する。
    // inOrder() は呼び出し順序を検証する Mockito の機能。逆順だと、送信直後にプロセスが落ちた場合に
    // 送ったことが記録されず、再起動後に二重送信してしまう。
    // ArgumentCaptor で awaitContextCompression の accepted 引数を取り出し、送信直後はまだ受付未確認（false）であることも確かめる。
    @Test
    void freshDispatchPersistsSubmissionBeforeTheWireSend() {
        var fixture = new Fixture("JAVA_DURABLE");
        when(fixture.records.findRecord(anyString(), anyString(), anyString(), anyString()))
                .thenReturn(Optional.empty());
        when(fixture.store.markContextCompressionSubmitted(eq(fixture.operation), anyString())).thenReturn(true);
        when(fixture.store.contextCompressionRequest("tenant", "session", "operation"))
                .thenReturn(Map.of("operationId", "operation", "expectedCompactionRevision", 0));
        fixture.coordinator.dispatch("tenant", "session", "operation");
        var order = org.mockito.Mockito.inOrder(fixture.store, fixture.harness);
        order.verify(fixture.store).markContextCompressionSubmitted(eq(fixture.operation), anyString());
        order.verify(fixture.harness).runContextCompression(eq("tenant"), eq("session"), any());
        var accepted = ArgumentCaptor.forClass(Boolean.class);
        verify(fixture.store).awaitContextCompression(eq(fixture.operation), anyString(), accepted.capture(), eq(null), anyLong());
        assertThat(accepted.getValue()).isFalse();
    }

    // 【補足】各テスト共通のモック一式。stage（admissionStage）だけ変えて操作レコードを作る。
    //   - store.claimContextCompression: 常にこの操作のリース（一時的な処理権）を取得できたことにする
    //   - harness.prepareContextCompression: 実際の準備はせず、submit() で runContextCompression を呼ぶ
    //     ラムダ（ContextCompressionSubmission は関数型インターフェースなのでラムダで実装できる）を返す
    //   - executor.execute: 別スレッドに回さず、その場で Runnable を実行する（テストを同期的・決定的にするため）
    private static final class Fixture {
        private final AgentStateStore store = mock(AgentStateStore.class);
        private final JdbcManagedExtensionRecordStore records = mock(JdbcManagedExtensionRecordStore.class);
        private final HarnessConnector harness = mock(HarnessConnector.class);
        private final OperationRecord operation;
        private final ContextCompressionCoordinator coordinator;

        Fixture(String stage) {
            operation = new OperationRecord("tenant", "session", "operation", OperationKind.CONTEXT_COMPRESSION,
                    "digest", "RUNNING", stage, "LEASED", "ACTIVE", null, "owner", 1, 1);
            when(store.claimContextCompression(anyString(), anyString(), anyString(), anyString(), any()))
                    .thenReturn(Optional.of(operation));
            when(harness.prepareContextCompression(anyString(), anyString(), any())).thenAnswer(invocation ->
                    (HarnessConnector.ContextCompressionSubmission) () -> harness.runContextCompression(
                            invocation.getArgument(0), invocation.getArgument(1), invocation.getArgument(2)));
            ExecutorService executor = mock(ExecutorService.class);
            doAnswer(invocation -> {
                invocation.<Runnable>getArgument(0).run();
                return null;
            }).when(executor).execute(any());
            coordinator = new ContextCompressionCoordinator(store, records, harness, executor, Clock.systemUTC(),
                    new ManagedAgentProperties());
        }
    }
}
