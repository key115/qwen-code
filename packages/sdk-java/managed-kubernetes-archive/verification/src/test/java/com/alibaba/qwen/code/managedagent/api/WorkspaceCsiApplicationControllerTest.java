package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiApplicationStore;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;

// 【補足】このファイルの役割: WorkspaceCsiApplicationController（CSI リタイアメント（退役）処理の
// 状態取得・freeze/cut/finalize コマンド・worker-authority 問い合わせを受ける内部 HTTP API）の
// レスポンスヘッダーを検証する。
// 【補足】MockMvc は Spring MVC のコントローラーを実サーバーなしで呼び出すテスト用クライアント。
// standaloneSetup で Spring コンテキスト全体を起動せず、コントローラーとフィルター
// （TenantContextFilter: テナント ID ヘッダーを読み取る）だけを組み立てている。
class WorkspaceCsiApplicationControllerTest {
    // 【補足】検証内容: GET（状態取得）と各 POST アクションのすべてで Cache-Control が
    // "no-store" ちょうど 1 個だけ返ること。テナントフィルターを通っても重複・欠落しないことを確認する。
    // 認可トークンを含む内部 API の応答がプロキシやブラウザにキャッシュされると
    // 古い状態や機密情報が再利用される恐れがあるため、この保証が必要。
    // ストアは Mockito でモック化し、どの引数でも固定の Status を返すようにして
    // コントローラー層のヘッダー処理だけに焦点を当てている。
    @Test
    void retainsOneExactNoStoreHeaderThroughTheTenantFilter() throws Exception {
        WorkspaceCsiApplicationStore store = mock(WorkspaceCsiApplicationStore.class);
        var status = new WorkspaceCsiApplicationStore.Status(
                "qwen-csi-application-retirement/1", "retirement", "SETTLING", 1,
                null, null, null);
        when(store.status(anyString(), anyString(), anyString(), anyString(), anyString())).thenReturn(status);
        when(store.command(anyString(), anyString(), anyString(), anyString(), any())).thenReturn(status);
        when(store.workerAuthority(anyString(), anyString(), anyString(), any())).thenReturn(Map.of("authorized", true));
        MockMvc mvc = MockMvcBuilders.standaloneSetup(new WorkspaceCsiApplicationController(store))
                .addFilters(new TenantContextFilter(new ObjectMapper()))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .build();
        String route = "/internal/managed-session-store/v1/sessions/session/csi-retirement";
        var read = mvc.perform(get(route).param("workspaceId", "workspace").param("retirementId", "retirement")
                .header(TenantContextFilter.HEADER, "tenant")
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, "original-token")).andReturn().getResponse();
        assertThat(read.getStatus()).isEqualTo(200);
        assertThat(read.getHeaders(HttpHeaders.CACHE_CONTROL)).containsExactly("no-store");
        // 【補足】ルート末尾に ":freeze" のように付ける Google API 風のカスタムメソッド形式で各コマンドを叩く。
        for (String action : new String[] {"freeze", "cut", "finalize", "worker-authority"}) {
            var response = mvc.perform(post(route + ":" + action)
                    .header(TenantContextFilter.HEADER, "tenant")
                    .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, "original-token")
                    .header(HttpHeaders.AUTHORIZATION, "Bearer original-token")
                    .contentType(MediaType.APPLICATION_JSON).content("{}")).andReturn().getResponse();
            assertThat(response.getStatus()).isEqualTo(200);
            assertThat(response.getHeaders(HttpHeaders.CACHE_CONTROL)).containsExactly("no-store");
        }
    }
}
