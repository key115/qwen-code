package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.WriterGrant;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.persistence.JdbcSessionResourceObjects;
import com.alibaba.qwen.code.managedagent.persistence.ManagedNativeJournalSnapshots;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpHeaders;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: api/ManagedSessionStoreController のテスト。
// このコントローラーは内部 API（managed-session-store）で、Harness（エージェント実行側）がセッションの
// 「書き込み権（writer grant）」を取得（acquire）・更新（renew）する窓口になる。
// 応答の WriterGrant には、サーバーが対応している機能フラグ（wakeDispatch、actionParking など）が載り、
// Harness はそれを見て使う機能を切り替える。ここでは acquire と renew の両方で同じ機能フラグが通知されることを検証する。
// 永続化層（Jdbc...Store）は Mockito の mock に置き換え、DB には接続しない。
class ManagedSessionStoreControllerTest {
    private final JdbcManagedSessionStore store = mock(JdbcManagedSessionStore.class);
    private final ManagedSessionStoreController controller = new ManagedSessionStoreController(
            store, mock(JdbcManagedUserMessageStore.class),
            mock(ManagedNativeJournalSnapshots.class), mock(JdbcSessionResourceObjects.class));

    // Both writer endpoints advertise: the Harness client replaces its grant
    // capabilities on every renewal.
    // 二つの書き込みエンドポイントがともに機能を通知する。Harness クライアントは更新のたびに、
    // 権限に含まれる機能を受け取った一覧で置き換えるためである。
    // 【補足】手順:
    //   1. store の acquire/renew は全フラグ false の grant を返すようスタブする。
    //   2. ReflectionTestUtils で private フィールド（本番では設定値から注入される機能フラグ）を true にする。
    //   3. acquire/renew の応答で各機能フラグが true になることを確認する。
    //   4. wakeDispatch を false にすると suspensionPlacementRelease も false になる（依存関係があること）を確認する。
    //   5. 元の grant オブジェクトは false のまま（コントローラーは元を書き換えず、新しい値を作って返す）ことを確認する。
    @Test
    void advertisesIndependentCapabilitiesOnAcquireAndRenew() {
        WriterGrant grant = new WriterGrant(1, 2, 3, 4, null, 0, false);
        when(store.acquireWriter(any(), any(), any(), any(), any())).thenReturn(grant);
        when(store.renewWriter(any(), any(), any(), any(), any())).thenReturn(grant);
        ReflectionTestUtils.setField(controller, "wakeDispatch", true);
        ReflectionTestUtils.setField(controller, "runtimeObservation", true);
        ReflectionTestUtils.setField(controller, "actionParking", true);
        TenantContext tenant = new TenantContext("tenant", "actor");

        for (WriterGrant advertised : List.of(
                controller.acquire(tenant, "session", "token", null, new HttpHeaders()),
                controller.renew(tenant, "session", "token", null, new HttpHeaders()))) {
            assertThat(advertised.wakeDispatch()).isTrue();
            assertThat(advertised.runtimeObservation()).isTrue();
            assertThat(advertised.actionParking()).isTrue();
            assertThat(advertised.backgroundActionParking()).isTrue();
            assertThat(advertised.wakeActionParking()).isTrue();
            assertThat(advertised.suspensionPlacementRelease()).isTrue();
        }
        ReflectionTestUtils.setField(controller, "wakeDispatch", false);
        assertThat(controller.acquire(tenant, "session", "token", null, new HttpHeaders())
                .suspensionPlacementRelease()).isFalse();
        assertThat(grant.wakeDispatch()).isFalse();
        assertThat(grant.runtimeObservation()).isFalse();
        assertThat(grant.actionParking()).isFalse();
        assertThat(grant.backgroundActionParking()).isFalse();
        assertThat(grant.wakeActionParking()).isFalse();
        assertThat(grant.suspensionPlacementRelease()).isFalse();
    }
}
