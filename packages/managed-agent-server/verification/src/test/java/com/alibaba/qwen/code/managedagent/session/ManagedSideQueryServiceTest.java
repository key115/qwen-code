package com.alibaba.qwen.code.managedagent.session;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.harness.HarnessConnector;
import com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.*;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.repository.ManagedSideQueries;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;

import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;

import static com.alibaba.qwen.code.managedagent.contracts.sidequery.ManagedSideQueryModels.PROCESSING_VERSION;
import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.*;

// 【補足】このファイルの役割: ManagedSideQueryService（サイドクエリ = メインの会話ターンとは別に、会話について
// 横から短く質問する "btw" 質問などを Harness に実行させる仕組み）の単体テスト。
// 検証の観点は主に 3 つ:
//   1. ディスパッチ時は DB で取得した claim（処理権）に紐づく凍結入力を送り、Session 自体には接続しない
//   2. 冪等な再送（replay）や機能無効時は Harness を呼ばずに記録済み結果を返す
//   3. reconcile()（定期的な後始末）で、提供側（Harness 上の実処理）が本当に止まるまで接続を保持し、
//      一時的な DB/通信エラーでは健全なクエリを中断しない
// DB 側 ManagedSideQueries と HarnessConnector/SideQueryTarget は Mockito の mock。
class ManagedSideQueryServiceTest {
    private final ManagedSideQueries queries = mock(ManagedSideQueries.class);
    private final HarnessConnector harness = mock(HarnessConnector.class);
    private final HarnessConnector.SideQueryTarget target = mock(HarnessConnector.SideQueryTarget.class);
    private final ManagedAgentProperties properties = new ManagedAgentProperties();
    private final Create request = new Create("btw", "manual", "question", "key", null, null);
    private final Claim claim = new Claim("instance", "boot", 1, "claim-token");
    private final Prefix prefix = new Prefix(1, 10, "digest", 9, "version", 3, 4);
    private ManagedSideQueryService service;
    private ExecutorService executor;

    // 【補足】各テスト前の共通準備。機能フラグ・セッションストア・Harness トークンを有効にし、
    // 「受け付け（admit）→ claim 取得 → 凍結入力（frozen）の読み出し → submit」がすべて成功する正常系を mock で組む。
    // executor は mock にして execute() に渡された Runnable をその場で実行させ、非同期処理を同期的に検証できるようにしている。
    @BeforeEach
    void setup() {
        properties.setSideQueriesEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getSessionStore().setBaseUrl("http://127.0.0.1:8080");
        properties.getHarness().setToken("harness-token");
        when(harness.supportsSideQueries()).thenReturn(true);
        when(harness.prepareSideQuery()).thenReturn(target);
        when(target.instanceId()).thenReturn("instance");
        when(target.bootId()).thenReturn("boot");
        when(target.submit(any())).thenReturn(Map.of("queryId", "query", "active", true));
        when(queries.claim("tenant", "session", "query", "instance", "boot")).thenReturn(claim);
        when(queries.frozen("tenant", "session", "query", claim)).thenReturn(new FrozenInput(
                "query", "tenant", "session", "workspace", "btw", "question", prefix, List.of(),
                PROCESSING_VERSION, "sha256:" + "a".repeat(64), System.currentTimeMillis() + 300_000, null, null));
        when(queries.get("tenant", "actor", "session", "query")).thenReturn(query("preparing"));
        when(queries.admit(eq("tenant"), eq("actor"), eq("session"), eq(request), anyBoolean()))
                .thenReturn(new Admission(query("preparing"), false, true));
        executor = mock(ExecutorService.class);
        doAnswer(call -> {
            call.getArgument(0, Runnable.class).run();
            return null;
        }).when(executor).execute(any());
        service = new ManagedSideQueryService(queries, properties, harness, executor);
    }

    // 【補足】Harness へ送る本文（submit の引数）を ArgumentCaptor で捕まえ、
    // 凍結入力のモデル設定ダイジェストと、結果を書き戻す内部 Store API の URL（Session ID・クエリ ID 入り）が入っていることを確認する。
    // また createOrLoad()（Session を Harness に読み込む＝接続する処理）を呼ばないこと、
    // 実行中の target を閉じないことを確認する。サイドクエリでメインの Session を接続すると、本来のターン処理と衝突するため。
    @Test
    void dispatchUsesClaimScopedInputAndNeverAttachesTheSession() {
        service.create("tenant", "actor", "session", request);
        @SuppressWarnings("unchecked")
        var body = ArgumentCaptor.forClass(Map.class);
        verify(target).submit(body.capture());
        assertThat(body.getValue()).containsEntry("modelConfigDigest", "sha256:" + "a".repeat(64));
        assertThat(((Map<?, ?>) body.getValue().get("store")).get("baseUrl")).isEqualTo(
                "http://127.0.0.1:8080/internal/managed-session-store/v1/sessions/session/side-queries/query");
        verify(harness, never()).createOrLoad(any(), any(), anyBoolean());
        verify(target, never()).close();
    }

    // 【補足】admit が replayed=true（同じ冪等キーで既に受け付け済み）を返したら、Harness の準備すら行わない。
    @Test
    void replayNeverRedispatches() {
        when(queries.admit("tenant", "actor", "session", request, true))
                .thenReturn(new Admission(query("running"), true, false));
        service.create("tenant", "actor", "session", request);
        verify(harness, never()).prepareSideQuery();
    }

    // 【補足】submit が例外を投げた＝Harness に届いたか不明（uncertain）な場合、再送はせず（submit は 1 回のみ）、
    // DB 上のクエリを side_query_dispatch_interrupted で中断扱いにし、提供側が非アクティブになったのを確認してから閉じる。
    // 不明なまま再送すると、Harness 側で同じクエリが二重実行される恐れがある。
    @Test
    void uncertainDispatchIsInterruptedAndOnlyObserved() {
        when(target.submit(any())).thenThrow(new IllegalStateException("uncertain"));
        service.create("tenant", "actor", "session", request);
        when(target.status(any(), any())).thenReturn(Map.of("active", false));
        service.reconcile();
        verify(target, times(1)).submit(any());
        verify(queries).interrupt("tenant", "session", "query", "side_query_dispatch_interrupted");
        verify(target).close();
    }

    // 【補足】DB 上は cancelled でも、Harness 側がまだ active=true の間は target を閉じない。
    // 2 回目の reconcile で active=false になって初めて close() する（実処理が終わる前に接続を捨てない）。
    @Test
    void cancelledProviderRetainsConnectorUntilItActuallySettles() {
        service.create("tenant", "actor", "session", request);
        when(queries.get("tenant", "actor", "session", "query")).thenReturn(query("cancelled"));
        when(target.status(any(), any())).thenReturn(Map.of("active", true), Map.of("active", false));
        service.reconcile();
        verify(target, never()).close();
        service.reconcile();
        verify(target).close();
    }

    // 【補足】機能フラグを無効にしても、admit は「新規生成不可（false）」で呼ばれ、既に完了済みの結果は再送として返せる。
    // Harness の準備は行わない。
    @Test
    void disablingAdmissionStillReplaysCompletedResults() {
        properties.setSideQueriesEnabled(false);
        when(queries.admit("tenant", "actor", "session", request, false))
                .thenReturn(new Admission(query("completed"), true, false));
        service.create("tenant", "actor", "session", request);
        verify(queries).admit("tenant", "actor", "session", request, false);
        verify(harness, never()).prepareSideQuery();
    }

    // 【補足】executor が満杯などで投入を拒否（RejectedExecutionException）した場合、
    // submit/status/cancel はどれも呼ばれず、target は 1 回だけ閉じられ、DB 上のクエリは中断扱いになる。
    // close() 後に二重に閉じないことも times(1) で確認している（実行情報がマップから取り除かれている）。
    @Test
    void rejectedDispatchReleasesAndRemovesItsExecution() {
        doThrow(new RejectedExecutionException()).when(executor).execute(any());
        service.create("tenant", "actor", "session", request);
        service.close();
        verify(target, times(1)).close();
        verify(target, never()).submit(any());
        verify(target, never()).status(any(), any());
        verify(target, never()).cancel(any(), any());
        verify(queries).interrupt("tenant", "session", "query", "side_query_dispatch_interrupted");
    }

    // 【補足】Session やクエリが削除されて DB 読み出し・中断がともに 404 になっても、Harness 側の実処理が
    // 終わるまでは接続を保持し、その間は cancel を送り続ける（2 回の reconcile で 2 回 cancel）。
    // 先に接続を捨てると、Harness 上で処理が走り続けているのを観測・停止できなくなる。
    @Test
    void deletedQueryStillRetainsWorkUntilTheProviderSettles() {
        service.create("tenant", "actor", "session", request);
        when(queries.get("tenant", "actor", "session", "query"))
                .thenThrow(new ManagedAgentException(404, "session_not_found", "Session was deleted"));
        when(queries.interrupt("tenant", "session", "query", "side_query_owner_lost"))
                .thenThrow(new ManagedAgentException(404, "side_query_not_found", "Query was deleted"));
        when(target.status(any(), any())).thenReturn(Map.of("active", true), Map.of("active", false));
        service.reconcile();
        verify(target, never()).close();
        service.reconcile();
        verify(target).close();
        verify(target, times(2)).cancel(any(), any());
    }

    // 【補足】DB の期限切れ処理（reconcileExpired）が失敗しても、同じ reconcile 内で Harness の状態監視は続け、
    // 非アクティブになった target を閉じることを確認する。
    @Test
    void failedExpirySweepDoesNotStopObservingPhysicalWork() {
        service.create("tenant", "actor", "session", request);
        when(queries.reconcileExpired()).thenThrow(new IllegalStateException("database unavailable"));
        when(target.status(any(), any())).thenReturn(Map.of("active", false));
        service.reconcile();
        verify(target).close();
    }

    // 【補足】DB 読み出しが一時的に失敗（デッドロックによるロールバック等）しても、健全なクエリを中断・キャンセルしない。
    @Test
    void transientReconcileReadDoesNotInterruptAHealthyQuery() {
        service.create("tenant", "actor", "session", request);
        when(queries.get("tenant", "actor", "session", "query"))
                .thenThrow(new IllegalStateException("deadlock rollback"))
                .thenReturn(query("running"));
        when(target.status(any(), any())).thenReturn(Map.of("active", true));
        service.reconcile();
        service.reconcile();
        verify(queries, never()).interrupt(any(), any(), any(), any());
        verify(target, never()).close();
        verify(target, never()).cancel(any(), any());
    }

    // 【補足】Harness への状態照会が一時的に失敗（接続リセット等）しても、健全なクエリを中断・キャンセルしない。
    @Test
    void transientStatusProbeDoesNotInterruptAHealthyQuery() {
        service.create("tenant", "actor", "session", request);
        when(queries.get("tenant", "actor", "session", "query")).thenReturn(query("running"));
        when(target.status(any(), any())).thenThrow(new IllegalStateException("connection reset"));
        service.reconcile();
        verify(queries, never()).interrupt(any(), any(), any(), any());
        verify(target, never()).close();
        verify(target, never()).cancel(any(), any());
    }

    // 【補足】テスト用ヘルパー: 指定状態（preparing / running / cancelled / completed など）のクエリ表現を作る。
    private Query query(String state) {
        return new Query("query", "session", "btw", "manual", "question", state, null,
                prefix, 1, "", Map.of(), null, 1, 1, System.currentTimeMillis() + 300_000);
    }
}
