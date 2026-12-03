package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: メモリーストア（エージェントの長期記憶の保存先）関連の HTTP コントローラーの単体テスト。
// - ManagedMemoryController: 公開 API /v1/agents/memory-stores（作成・一覧）。
// - ManagedMemorySessionController: Hosted Harness から呼ばれる内部 API
//   /internal/managed-session-store/v1/sessions/{id}/memory:query。
// Spring コンテキスト全体は起動せず、MockMvcBuilders.standaloneSetup() でコントローラー単体を組み立て、
// リポジトリやサービスは Mockito のモックに差し替えて HTTP 層の振る舞い（認証主体の扱い・キャッシュ禁止ヘッダー）だけを見る。

import com.alibaba.qwen.code.managedagent.api.ApiExceptionHandler;
import com.alibaba.qwen.code.managedagent.api.ManagedMemoryController;
import com.alibaba.qwen.code.managedagent.api.ManagedMemorySessionController;
import com.alibaba.qwen.code.managedagent.api.TenantContextArgumentResolver;
import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Query;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Result;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Store;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryRepository;
import com.alibaba.qwen.code.managedagent.memory.ManagedMemoryService;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

class ManagedMemoryControllerTest {
    private final MemoryRepository repository = mock(MemoryRepository.class);
    // 【補足】公開 API 用の MockMvc。TenantContextArgumentResolver がリクエスト属性からテナント情報（TenantContext）を
    // コントローラー引数へ渡し、ApiExceptionHandler が例外を 400/401 などの HTTP エラーへ変換する（本番と同じ部品）。
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(new ManagedMemoryController(repository))
            .setCustomArgumentResolvers(new TenantContextArgumentResolver())
            .setControllerAdvice(new ApiExceptionHandler()).build();

    // 【補足】内部 API の応答に Cache-Control: no-store がちょうど 1 つだけ付くことを確認する。
    // メモリー情報はキャッシュされてはならず、フィルターとコントローラーの両方がヘッダーを付けて重複する不具合を防ぐ。
    // ここでは TenantContextFilter（ヘッダー X-Qwen-Tenant-Id / X-Qwen-Managed-Writer-Token を読む）も通して検証する。
    @Test
    void internalMemoryResponseHasExactlyOneNoStoreDirective() throws Exception {
        var service = mock(ManagedMemoryService.class);
        var request = new Query("workspace", "writer", 1, "binding", null, null, null, null, null, null);
        when(service.query("tenant", "session", "synthetic-writer", request)).thenReturn(Result.binding("memstore_owned"));
        var callbacks = MockMvcBuilders.standaloneSetup(new ManagedMemorySessionController(service))
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .addFilters(new TenantContextFilter(new ObjectMapper())).build();
        var response = callbacks.perform(post("/internal/managed-session-store/v1/sessions/session/memory:query")
                        .header("X-Qwen-Tenant-Id", "tenant").header("X-Qwen-Managed-Writer-Token", "synthetic-writer")
                        .contentType(MediaType.APPLICATION_JSON).content(new ObjectMapper().writeValueAsBytes(request)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.memoryStoreId").value("memstore_owned"))
                .andReturn().getResponse();
        assertThat(response.getHeaders("Cache-Control")).containsExactly("no-store");
    }

    // 【補足】所有者は認証済みの TenantContext からだけ決め、リクエスト側から指定させないことを確認する:
    // 1. ボディに actorId、クエリに tenantId を入れて他人を指定しようとすると 400。
    // 2. 主体（actor）が null の TenantContext は 401。
    // 3. ここまでリポジトリが一度も呼ばれていないこと（verifyNoInteractions）＝拒否が DB アクセスより前に起きる。
    // 4. 正しい呼び出しでは認証主体 ("tenant","owner") で create/list され、no-store ヘッダーが付く。
    // なりすまし（他テナント・他ユーザーのメモリーを作る／見る）を防ぐための検証。
    @Test
    void usesAuthenticatedOwnerAndRejectsBodyAndQuerySelectors() throws Exception {
        var owner = new TenantContext("tenant", "owner");
        mvc.perform(post("/v1/agents/memory-stores").requestAttr(TenantContextFilter.ATTRIBUTE, owner)
                .contentType(MediaType.APPLICATION_JSON).content("{\"actorId\":\"foreign\"}"))
                .andExpect(status().isBadRequest());
        mvc.perform(get("/v1/agents/memory-stores?tenantId=foreign").requestAttr(TenantContextFilter.ATTRIBUTE, owner))
                .andExpect(status().isBadRequest());
        mvc.perform(get("/v1/agents/memory-stores").requestAttr(TenantContextFilter.ATTRIBUTE, new TenantContext("tenant", null)))
                .andExpect(status().isUnauthorized());
        verifyNoInteractions(repository);
        when(repository.create("tenant", "owner")).thenReturn(new Store("memstore_owned", 123));
        when(repository.list("tenant", "owner")).thenReturn(List.of(new Store("memstore_owned", 123)));
        mvc.perform(post("/v1/agents/memory-stores").requestAttr(TenantContextFilter.ATTRIBUTE, owner)
                .contentType(MediaType.APPLICATION_JSON).content("{}"))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.id").value("memstore_owned"));
        mvc.perform(get("/v1/agents/memory-stores").requestAttr(TenantContextFilter.ATTRIBUTE, owner))
                .andExpect(status().isOk()).andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.data[0].created_at").value(123));
        verify(repository).create("tenant", "owner");
        verify(repository).list("tenant", "owner");
    }
}
