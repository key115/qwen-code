package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.DaemonHttpException;
import com.alibaba.qwen.code.daemon.HarnessRuntimeRecovery;
import com.alibaba.qwen.code.daemon.HarnessSessionRef;
import com.alibaba.qwen.code.daemon.HostedHarnessClient;
import com.alibaba.qwen.code.daemon.HostedHarnessPlacement;
import com.alibaba.qwen.code.daemon.LoadHarnessSession;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessAttachmentLostFailure;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.test.util.ReflectionTestUtils;

import java.net.URI;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiFunction;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: QwenHostedHarnessConnector が「消えた接続（vanished attachment）」を
// 正しく扱うことを再現・検証するテスト。
// 消えた接続とは: コントロールプレーンがキャッシュしている HarnessSessionRef（Harness 上の Session への参照）が、
// Harness 側ではもう存在しない状態（Harness の再起動・別プロセスへの移動など）。このとき Harness は
// 404 hosted_session_not_found を返す。
// 検証のポイント:
// - ターン送信・継続は HarnessAttachmentLostFailure に変換し、後続の復旧（recoverManagedRuntime）で
//   Harness が受け入れる種類の load（受動的 or 復旧駆動）で取り直せること。
// - 承認回答・自動化・メッセージ・子エージェントなど「安全に再実行できる受付」は受動的 load で自動復旧すること。
// - キャンセルや改名など受付以外の操作は、元の 404 をそのまま返すこと（勝手に再実行しない）。
// - 古い参照の掃除（evictVanished / completeRecovery）が遅れて実行されても、新しい参照や
//   復旧マーカー（pendingRecovery）を消さないこと（競合状態の防止）。
// フィクスチャ（モックのクライアントやコネクター）は QwenHostedHarnessConnectorTest の private static
// メソッドをリフレクションで呼んで共有している（末尾の fixture() を参照）。
class QwenHostedVanishedAttachmentReproductionTest {
    private static final String SESSION = "33333333-3333-4333-8333-333333333333";

    @ParameterizedTest
    @ValueSource(strings = {"submit", "continue"})
    // 【補足】手順:
    // 1. 最初の load は古い参照 stale を返す。2 回目以降は、受動的（passive）か復旧駆動（driving）の load でなければ
    //    409 hosted_session_already_attached で拒否する（＝常駐 Harness が受け付ける load の種類を模す）。
    // 2. stale でのターン送信（submit）/継続（continue）が 404 になる → HarnessAttachmentLostFailure になり、
    //    その時点では再 load していない（load 回数 1）。
    // 3. recoverManagedRuntime が Harness に受け入れられる load で fresh を取得し、復旧情報を返す（load 回数 2）。
    void turnRecoveryUsesALoadTheResidentHarnessAccepts(String verb) {
        HostedHarnessClient client = fixture("harnessClient");
        var stale = mock(HarnessSessionRef.class);
        var fresh = mock(HarnessSessionRef.class);
        String bootId = client.capabilities().getBootId();
        when(fresh.getHarnessBootId()).thenReturn(bootId);
        when(fresh.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        var loads = new AtomicInteger();
        when(client.loadSession(any())).thenAnswer(call -> {
            LoadHarnessSession load = call.getArgument(0);
            if (loads.getAndIncrement() == 0) {
                return stale;
            }
            boolean passive = Boolean.TRUE.equals(ReflectionTestUtils.getField(load,
                    "passiveManagedRuntimeRecovery"));
            boolean driving = Boolean.TRUE.equals(ReflectionTestUtils.getField(load, "driveRuntimeRecovery"));
            if (!passive && !driving) {
                throw refusal(409, "hosted_session_already_attached");
            }
            return fresh;
        });
        QwenHostedHarnessConnector connector = fixture("connector", client);
        List<Map<String, Object>> content = List.of(Map.of("type", "text", "text", "hi"));
        String prompt = "66666666-6666-4666-8666-666666666666";
        Runnable operation;
        if ("submit".equals(verb)) {
            when(client.submitTurn(any())).thenAnswer(call -> {
                SubmitHarnessTurn turn = call.getArgument(0);
                assertThat(ReflectionTestUtils.getField(turn, "session")).isSameAs(stale);
                throw refusal(404, "hosted_session_not_found");
            });
            operation = () -> connector.submit("tenant-a", SESSION, prompt, content,
                    SubmitHarnessTurn.computePayloadDigest(content));
        } else {
            when(client.continueManagedRuntime(stale, prompt, "checkpoint", "activation"))
                    .thenThrow(refusal(404, "hosted_session_not_found"));
            operation = () -> connector.continueManagedRuntime("tenant-a", SESSION, prompt,
                    "checkpoint", "activation");
        }
        assertThatThrownBy(operation::run).isInstanceOf(HarnessAttachmentLostFailure.class);
        assertThat(loads).hasValue(1);
        assertThat(connector.recoverManagedRuntime("tenant-a", SESSION, false).runtimeRecovery()).isNotNull();
        assertThat(loads).hasValue(2);
    }

    @ParameterizedTest
    @ValueSource(strings = {"evict", "complete"})
    // 【補足】既に新しい参照 fresh がキャッシュされている状態で、古い参照 stale についての後始末
    // （evictVanished = 消えた接続の破棄 / completeRecovery = 復旧完了の記録）が遅れて届いても、fresh と
    // その復旧マーカーが残ること。private メソッドは ReflectionTestUtils.invokeMethod で直接呼んでいる。
    void delayedCallbackPreservesANewerAttachmentAndItsRecoveryMarker(String callback) {
        HostedHarnessClient client = fixture("harnessClient");
        QwenHostedHarnessConnector connector = fixture("connector", client);
        var stale = mock(HarnessSessionRef.class);
        var fresh = mock(HarnessSessionRef.class);
        String bootId = client.capabilities().getBootId();
        when(fresh.getHarnessBootId()).thenReturn(bootId);
        when(fresh.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        when(client.loadSession(any())).thenReturn(fresh);
        connector.createOrLoad("tenant-a", SESSION, true, true);
        Object key = ReflectionTestUtils.invokeMethod(connector, "attachmentKey", "tenant-a", SESSION);

        if ("evict".equals(callback)) {
            ReflectionTestUtils.invokeMethod(connector, "evictVanished",
                    "tenant-a", SESSION, stale, refusal(404, "hosted_session_not_found"));
        } else {
            ReflectionTestUtils.invokeMethod(connector, "completeRecovery", key, stale);
        }

        Map<?, ?> refs = (Map<?, ?>) ReflectionTestUtils.getField(connector, "attachments");
        assertThat(refs.get(key)).isSameAs(fresh);
        assertThat(connector.recoverManagedRuntime("tenant-a", SESSION, false).runtimeRecovery()).isNotNull();
        verify(client).loadSession(any());
    }

    // 【補足】競合状態（race condition）をスレッドとラッチで決定的に再現するテスト。手順:
    // 1. attachments マップを、削除直後に release ラッチが開くまで待つ特製 ConcurrentHashMap に差し替える。
    // 2. 別スレッド worker で古い参照の evictVanished を実行 → マップから削除した直後で一時停止する。
    // 3. その隙にメインスレッドで createOrLoad を実行し、新しい参照 fresh と復旧マーカーを登録する。
    // 4. worker を再開させ、終了後も fresh と復旧マーカーが残っていることを確認する。
    // 古い削除処理が後から「マーカーも消す」と、新しい接続の復旧が行われなくなるバグを防ぐ。
    @Test
    @SuppressWarnings("unchecked")
    void oldEvictionPreservesMarkerPublishedWithANewerReference() throws Exception {
        HostedHarnessClient client = fixture("harnessClient");
        QwenHostedHarnessConnector connector = fixture("connector", client);
        var stale = mock(HarnessSessionRef.class);
        var fresh = mock(HarnessSessionRef.class);
        String bootId = client.capabilities().getBootId();
        when(fresh.getHarnessBootId()).thenReturn(bootId);
        when(fresh.getRuntimeRecovery()).thenReturn(mock(HarnessRuntimeRecovery.class));
        when(client.loadSession(any())).thenReturn(fresh);
        var removed = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var refs = new ConcurrentHashMap<Object, HarnessSessionRef>() {
            @Override
            public boolean remove(Object key, Object value) {
                boolean result = super.remove(key, value);
                if (result) {
                    afterRemoval();
                }
                return result;
            }

            @Override
            public HarnessSessionRef computeIfPresent(Object key,
                    BiFunction<? super Object, ? super HarnessSessionRef, ? extends HarnessSessionRef> update) {
                HarnessSessionRef result = super.computeIfPresent(key, update);
                if (result == null) {
                    afterRemoval();
                }
                return result;
            }

            private void afterRemoval() {
                removed.countDown();
                try {
                    if (!release.await(5, TimeUnit.SECONDS)) {
                        throw new AssertionError("Replacement was not published");
                    }
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new AssertionError(error);
                }
            }
        };
        ReflectionTestUtils.setField(connector, "attachments", refs);
        Object key = ReflectionTestUtils.invokeMethod(connector, "attachmentKey", "tenant-a", SESSION);
        Set<Object> markers = (Set<Object>) ReflectionTestUtils.getField(connector, "pendingRecovery");
        refs.put(key, stale);
        markers.add(key);
        var failure = new AtomicReference<Throwable>();
        var worker = new Thread(() -> {
            try {
                ReflectionTestUtils.invokeMethod(connector, "evictVanished",
                        "tenant-a", SESSION, stale, refusal(404, "hosted_session_not_found"));
            } catch (Throwable error) {
                failure.set(error);
            }
        });
        worker.start();
        try {
            assertThat(removed.await(5, TimeUnit.SECONDS)).isTrue();
            connector.createOrLoad("tenant-a", SESSION, true, true);
        } finally {
            release.countDown();
            worker.join(5000);
        }
        assertThat(worker.isAlive()).isFalse();
        assertThat(failure.get()).isNull();
        assertThat(refs.get(key)).isSameAs(fresh);
        assertThat(markers).contains(key);
        assertThat(connector.recoverManagedRuntime("tenant-a", SESSION, false).runtimeRecovery()).isNotNull();
    }

    // 【補足】スキル候補の読み取りが 404 になった場合は、自動復旧せずに元の例外（同一インスタンス）を返す。
    @Test
    void runtimeSkillReadKeepsItsCodedRefusal() {
        HostedHarnessClient client = fixture("harnessClient");
        var stale = mock(HarnessSessionRef.class);
        when(client.loadSession(any())).thenReturn(stale);
        QwenHostedHarnessConnector connector = fixture("connector", client);
        connector.rename("tenant-a", SESSION, "title");
        var vanished = refusal(404, "hosted_session_not_found");
        doThrow(vanished).when(client).runtimeSkillCandidates(any());
        assertThatThrownBy(() -> connector.runtimeSkillCandidates("tenant-a", SESSION)).isSameAs(vanished);
    }

    // 【補足】Harness プール（複数インスタンス）構成で、配置（placement）を指定した再試行呼び出しのケース。
    // 受動的 load で接続を取り直して 1 回だけ実行し、それでも 404 なら 2 回目の拒否をそのまま返す（無限に再試行しない）。
    @Test
    void aPoolRetryPassivelyLoadsAndPreservesASecondCodedRefusal() {
        HostedHarnessClient client = fixture("harnessClient");
        QwenHostedHarnessConnector connector = fixture("connector", client);
        String bootId = client.capabilities().getBootId();
        var fresh = mock(HarnessSessionRef.class);
        when(fresh.getHarnessBootId()).thenReturn(bootId);
        when(client.loadSession(any())).thenAnswer(call -> {
            LoadHarnessSession load = call.getArgument(0);
            assertThat(ReflectionTestUtils.getField(load, "passiveManagedRuntimeRecovery")).isEqualTo(true);
            return fresh;
        });
        var endpoint = new HarnessDiscovery.Endpoint("instance-a", URI.create("http://127.0.0.1:4101"), true);
        connector.configurePool(endpoint, client, null, null);
        var retry = new QwenHostedHarnessConnector.PoolCall("tenant-a", SESSION,
                new HostedHarnessPlacement("instance-a", bootId, 2), "w".repeat(32), true);
        var body = Map.<String, Object>of("kind", "submit_input");
        var refused = refusal(404, "hosted_session_not_found");
        when(client.runChannelOperation(fresh, body)).thenThrow(refused);

        assertThatThrownBy(() -> connector.withPlacement(retry,
                () -> connector.runChannelOperation("tenant-a", SESSION, body))).isSameAs(refused);
        verify(client).loadSession(any());
        verify(client).runChannelOperation(fresh, body);
    }

    @ParameterizedTest
    @ValueSource(strings = {"approval", "question", "automation", "message", "child"})
    // 【補足】「受付（admission）」系の操作（承認回答・質問への回答・自動化・メッセージ・子エージェント操作）は
    // 冪等に再実行できるので、stale が 404 なら受動的 load で fresh を取得して同じ操作を fresh で再実行する。
    // 以後の操作（rename）も fresh を使うことで、キャッシュが更新されたことも確認する。
    void safeAdmissionsRecoverPassively(String verb) {
        HostedHarnessClient client = fixture("harnessClient");
        QwenHostedHarnessConnector connector = fixture("connector", client);
        var stale = mock(HarnessSessionRef.class);
        var fresh = mock(HarnessSessionRef.class);
        String bootId = client.capabilities().getBootId();
        when(fresh.getHarnessBootId()).thenReturn(bootId);
        var loads = new AtomicInteger();
        when(client.loadSession(any())).thenAnswer(call -> {
            if (loads.getAndIncrement() == 0) {
                return stale;
            }
            LoadHarnessSession load = call.getArgument(0);
            assertThat(ReflectionTestUtils.getField(load, "passiveManagedRuntimeRecovery"))
                    .isEqualTo(true);
            return fresh;
        });
        connector.rename("tenant-a", SESSION, "initial");
        var vanished = refusal(404, "hosted_session_not_found");
        Map<String, Object> body = Map.of("kind", "admit");
        var response = new ObjectMapper().valueToTree("question".equals(verb)
                ? Map.of("answers", List.of(Map.of("questionId", "question", "text", "yes")))
                : Map.of("optionId", "allow"));
        switch (verb) {
            case "approval" -> {
                doThrow(vanished).when(client).resolveAction(eq(stale), anyString(), anyString(), anyLong(), anyString());
                connector.resolveAction("tenant-a", SESSION, "action", response);
                verify(client).resolveAction(eq(fresh), anyString(), anyString(), anyLong(), anyString());
            }
            case "question" -> {
                doThrow(vanished).when(client).resolveQuestion(eq(stale), anyString(), any(), anyLong(), anyString());
                connector.resolveAction("tenant-a", SESSION, "action", response);
                verify(client).resolveQuestion(eq(fresh), anyString(), any(), anyLong(), anyString());
            }
            case "automation" -> {
                when(client.runAutomationOperation(stale, body)).thenThrow(vanished);
                connector.runAutomationOperation("tenant-a", SESSION, body);
                verify(client).runAutomationOperation(fresh, body);
            }
            case "message" -> {
                when(client.runMessageOperation(stale, body)).thenThrow(vanished);
                connector.runMessageOperation("tenant-a", SESSION, body);
                verify(client).runMessageOperation(fresh, body);
            }
            case "child" -> {
                doThrow(vanished).when(client).runChildOperation(stale, body);
                connector.runChildOperation("tenant-a", SESSION, body);
                verify(client).runChildOperation(fresh, body);
            }
            default -> throw new AssertionError(verb);
        }
        verify(client, times(2)).loadSession(any());
        connector.rename("tenant-a", SESSION, "after");
        verify(client).updateSessionTitle(fresh, "after");
    }

    @ParameterizedTest
    @ValueSource(strings = {"cancel", "cancel_run", "stop", "child_cancel", "close_scope", "cancel_delivery", "rename"})
    // 【補足】キャンセル・停止・スコープのクローズ・配送キャンセル・改名など受付以外の操作は、接続が消えていたら
    // 自動復旧せず元の 404 をそのまま返す（load は最初の 1 回だけ）。消えた Session に対して取り消しを
    // 再実行しても意味がなく、呼び出し側が状況を判断すべきため。
    void cancellationsAndOtherNonAdmissionsKeepTheOriginalRefusal(String verb) {
        HostedHarnessClient client = fixture("harnessClient");
        QwenHostedHarnessConnector connector = fixture("connector", client);
        var stale = mock(HarnessSessionRef.class);
        when(client.loadSession(any())).thenReturn(stale);
        connector.rename("tenant-a", SESSION, "initial");
        var vanished = refusal(404, "hosted_session_not_found");
        var body = Map.<String, Object>of("kind", "child_cancel".equals(verb) ? "cancel" : verb);
        Runnable operation;
        switch (verb) {
            case "cancel" -> {
                doThrow(vanished).when(client).cancelTurn(stale);
                operation = () -> connector.cancel("tenant-a", SESSION);
            }
            case "cancel_run" -> {
                when(client.runAutomationOperation(stale, body)).thenThrow(vanished);
                operation = () -> connector.runAutomationOperation("tenant-a", SESSION, body);
            }
            case "stop" -> {
                when(client.runMessageOperation(stale, body)).thenThrow(vanished);
                operation = () -> connector.runMessageOperation("tenant-a", SESSION, body);
            }
            case "child_cancel", "close_scope" -> {
                doThrow(vanished).when(client).runChildOperation(stale, body);
                operation = () -> connector.runChildOperation("tenant-a", SESSION, body);
            }
            case "cancel_delivery" -> {
                when(client.runChannelOperation(stale, body)).thenThrow(vanished);
                operation = () -> connector.runChannelOperation("tenant-a", SESSION, body);
            }
            case "rename" -> {
                doThrow(vanished).when(client).updateSessionTitle(stale, "after");
                operation = () -> connector.rename("tenant-a", SESSION, "after");
            }
            default -> throw new AssertionError(verb);
        }
        assertThatThrownBy(operation::run).isSameAs(vanished);
        verify(client).loadSession(any());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    @SuppressWarnings("unchecked")
    // 【補足】evictVanished は通常キャッシュと MCP 管理専用キャッシュの両方から古い参照を取り除くが、
    // 管理専用キャッシュに既に新しい参照が入っていればそれは残す（参照が一致する場合だけ削除する）。
    void evictionHandlesBothCachesWithoutRemovingANewerManagementRef(boolean newerManagement) {
        HostedHarnessClient client = fixture("harnessClient");
        QwenHostedHarnessConnector connector = fixture("connector", client);
        var stale = mock(HarnessSessionRef.class);
        var fresh = mock(HarnessSessionRef.class);
        Object key = ReflectionTestUtils.invokeMethod(connector, "attachmentKey", "tenant-a", SESSION);
        Map<Object, HarnessSessionRef> ordinary = (Map<Object, HarnessSessionRef>) ReflectionTestUtils.getField(connector, "attachments");
        Map<Object, HarnessSessionRef> management = (Map<Object, HarnessSessionRef>) ReflectionTestUtils.getField(connector, "mcpManagementAttachments");
        ordinary.put(key, stale);
        management.put(key, newerManagement ? fresh : stale);
        ReflectionTestUtils.invokeMethod(connector, "evictVanished", "tenant-a", SESSION, stale,
                refusal(404, "hosted_session_not_found"));
        assertThat(ordinary).isEmpty();
        if (newerManagement) {
            assertThat(management.get(key)).isSameAs(fresh);
        } else {
            assertThat(management).isEmpty();
        }
    }

    // 【補足】Harness デーモンからの HTTP エラー応答を模した例外を作る。コンストラクタが非公開なので
    // setAccessible(true) で呼び出す。本文は {"code":"..."} 形式の JSON。
    private static DaemonHttpException refusal(int status, String code) {
        try {
            var constructor = DaemonHttpException.class.getDeclaredConstructor(String.class, int.class, String.class);
            constructor.setAccessible(true);
            return constructor.newInstance("admission", status, "{\"code\":\"" + code + "\"}");
        } catch (ReflectiveOperationException error) {
            throw new AssertionError(error);
        }
    }

    // 【補足】QwenHostedHarnessConnectorTest の private static なファクトリーメソッド（harnessClient / connector）を
    // リフレクションで呼び出し、同じ設定のモックやコネクターを再利用する。
    private static <T> T fixture(String method, Object... arguments) {
        return ReflectionTestUtils.invokeMethod(QwenHostedHarnessConnectorTest.class, method, arguments);
    }
}
