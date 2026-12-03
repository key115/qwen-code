package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels.AcquireWriterRequest;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedSessionStore;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.h2.jdbcx.JdbcDataSource;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

// 【補足】このファイルの役割: api/ToolPublicationController（内部 API managed-tool-publications のコントローラー）のテスト。
// 「ツール公開（tool publication）」は、エージェントのツール実行結果（stdout などのストリームや成果物リソース）を
// セグメント単位で書き込み → 封印（seal）→ 完了（finish）する仕組みで、Harness（エージェント実行側）がこの内部 API を呼ぶ。
// 検証内容:
//   1. 書き込み系ルートが、処理中（PENDING）なら 202、完了済み（SUCCEEDED/FAILED）の再実行なら 200 を返すこと
//   2. 存在しない公開 ID には 404、ただし書き込み権トークンの認証を先に行う（不正トークンなら 403）こと
//   3. range 要求の数値（offset/length）の型変換・オーバーフローを読み取り前に拒否すること
// 1・3 はデータ層を mock にしてコントローラーのメソッドを直接呼び、2 は H2 インメモリ DB と MockMvc で HTTP 経由の結合テストを行う。
class ToolPublicationControllerTest {
    // 【補足】5 種類の書き込みルートそれぞれについて、データ層が返す状態（PENDING/SUCCEEDED/FAILED）に応じた
    // HTTP ステータス（202/200）、本文がデータ層の結果そのものであること、Cache-Control: no-store が付くことを検証する。
    // Java の switch 式（case ... -> ...）でルート名ごとに呼ぶメソッドを切り替えている。
    @ParameterizedTest
    @ValueSource(strings = {"segment", "resource", "seal", "prefix", "finish"})
    void producerRoutesAcceptPendingWorkAndReturnCompletedReplays(String route) throws Exception {
        var properties = new ManagedAgentProperties();
        properties.getToolPublication().setEntryConcurrency(1);
        var data = mock(ToolPublicationDataStore.class);
        var controller = new ToolPublicationController(mock(ToolPublicationStore.class), data,
                mock(ToolPublicationAdmissionStore.class), properties);
        var result = new ObjectMapper().createObjectNode().put("state", "PENDING");
        when(data.publishSegment(any(), eq("publication"), eq("token"), eq("operation"),
                eq("stdout"), eq(0), any(), eq(null))).thenReturn(result);
        when(data.publishResource(any(), eq("publication"), eq("token"), eq("operation"),
                eq("content:test"), eq("managed-tool-result-content"), any())).thenReturn(result);
        when(data.seal(any(), eq("publication"), eq("token"), eq("operation"), eq("stdout"),
                eq(1), eq(1L), eq("digest"))).thenReturn(result);
        when(data.prefix(any(), eq("publication"), eq("token"), eq("operation"), eq("stdout")))
                .thenReturn(result);
        when(data.finish(any(), eq("publication"), eq("token"), eq("operation"), any()))
                .thenReturn(result);
        for (String state : new String[] {"PENDING", "SUCCEEDED", "FAILED"}) {
            result.put("state", state);
            var request = new MockHttpServletRequest();
            request.setContent("{\"segmentCount\":1,\"byteLength\":1,\"digest\":\"digest\"}"
                    .getBytes(StandardCharsets.UTF_8));
            var tenant = new TenantContext("tenant", null);
            var response = switch (route) {
                case "segment" -> controller.segment(tenant, "session", "publication", "stdout", 0,
                        "workspace", "token", "operation", null, request);
                case "resource" -> controller.resource(tenant, "session", "publication", "managed-tool-result-content",
                        "content:test", "workspace", "token", "operation", request);
                case "seal" -> controller.seal(tenant, "session", "publication", "stdout", "workspace", "token", "operation", request);
                case "prefix" -> controller.prefix(tenant, "session", "publication", "stdout", "workspace", "token", "operation");
                case "finish" -> controller.finish(tenant, "session", "publication", "workspace", "token", "operation", request);
                default -> throw new AssertionError(route);
            };
            assertThat(response.getStatusCode().value()).isEqualTo(state.equals("PENDING") ? 202 : 200);
            assertThat(response.getBody()).isSameAs(result);
            assertThat(response.getHeaders().getCacheControl()).isEqualTo("no-store");
        }
    }

    // 【補足】以下は MockMvc（HTTP 経由）テスト用の固定値と状態。setupPublicationReads() で初期化する。
    private static final String TENANT = "tenant";
    private static final String WORKSPACE = "workspace";
    private static final String SESSION = "session";
    private static final String PUBLICATION_URL = "/internal/managed-tool-publications/v1/sessions/"
            + SESSION + "/publications/missing-publication";
    private MockMvc mvc;
    private String writerToken;

    // 【補足】正しい書き込み権トークンで、存在しない公開 ID にアクセスすると 404 managed_tool_publication_unknown になることを検証する。
    @ParameterizedTest
    @ValueSource(strings = {"/finished", "/admissions/prepare", "/range"})
    void returnsNotFoundForUnknownPublication(String route) throws Exception {
        setupPublicationReads();
        mvc.perform(publicationRequest(route, writerToken))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.error.code").value("managed_tool_publication_unknown"));
    }

    // 【補足】不正なトークンでは、公開 ID の存在確認より先に認証で 403 になることを検証する。
    // 先に存在確認をすると、未認証の相手に「その ID が存在するか」を推測させてしまう（情報漏えい）ため。
    @ParameterizedTest
    @ValueSource(strings = {"/finished", "/admissions/prepare", "/range"})
    void authenticatesWriterBeforeLookingUpPublication(String route) throws Exception {
        setupPublicationReads();
        mvc.perform(publicationRequest(route, "invalid-writer-token-invalid-writer-token"))
                .andExpect(status().isForbidden())
                .andExpect(jsonPath("$.error.code").value("writer_credential_invalid"));
    }

    // 【補足】offset/length が文字列（"1"）・小数（1.5）・32 ビット超（4294967297）・long 超（9223372036854775808）の場合に、
    // 暗黙の型変換や桁あふれで受け入れず IllegalArgumentException で拒否し、データ層に一切触れない（verifyNoInteractions）ことを検証する。
    @Test
    void rejectsCoercedOrOverflowedRangeNumbersBeforeReading() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getToolPublication().setEntryConcurrency(1);
        ToolPublicationDataStore data = mock(ToolPublicationDataStore.class);
        ToolPublicationController controller = new ToolPublicationController(
                mock(ToolPublicationStore.class), data,
                mock(ToolPublicationAdmissionStore.class), properties);
        for (String pair : new String[] {
                "\"offset\":\"1\",\"length\":2",
                "\"offset\":1.5,\"length\":2",
                "\"offset\":0,\"length\":4294967297",
                "\"offset\":9223372036854775808,\"length\":1",
                "\"offset\":0,\"length\":\"2\""}) {
            MockHttpServletRequest request = new MockHttpServletRequest();
            request.setContent(("{\"manifestRef\":{},\"expectedIdentity\":{},\"streamId\":\"stdout\","
                    + pair + "}").getBytes(StandardCharsets.UTF_8));
            assertThatThrownBy(() -> controller.range(new TenantContext("tenant", null),
                    "session", "publication", "workspace", "writer-token", request))
                    .isInstanceOf(IllegalArgumentException.class)
                    .hasMessageContaining("Invalid publication range");
        }
        verifyNoInteractions(data);
    }

    // 【補足】MockMvc テストの準備:
    //   1. テストごとに一意な H2 インメモリ DB（MySQL 互換）を作りスキーマを初期化
    //   2. 書き込み権トークンを発行し、セッションの writer を取得（ACTIVE なセッションを用意）
    //   3. 本物の ToolPublicationStore / DataStore / AdmissionStore でコントローラーを組み立てる（オブジェクトストレージ等は mock）
    //   4. MockMvc を standalone 構成で作り、テナント解決・例外ハンドラー・テナントフィルターを本番同様に組み込む
    private void setupPublicationReads() {
        JdbcDataSource source = new JdbcDataSource();
        source.setURL("jdbc:h2:mem:publication-controller-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(source);
        JdbcTemplate jdbc = new ManagedSchemaJdbcTemplate(source);
        DataSourceTransactionManager manager = new DataSourceTransactionManager(source);
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getSessionStore().setBindingKey("0123456789abcdef0123456789abcdef");
        properties.getToolPublication().setEntryConcurrency(1);
        WriterCredentialPolicy credentials = new WriterCredentialPolicy(properties);
        JdbcManagedSessionStore sessions = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedSessionStore(jdbc, credentials);
        writerToken = credentials.issue(TENANT, WORKSPACE, SESSION);
        var grant = new TransactionTemplate(manager).execute(transaction -> sessions.acquireWriter(
                TENANT, SESSION, writerToken, new AcquireWriterRequest(WORKSPACE, "writer", 60_000L)));
        assertThat(grant.writerGeneration()).isEqualTo(1);
        assertThat(sessions.restore(TENANT, WORKSPACE, SESSION, writerToken).state()).isEqualTo("ACTIVE");
        ToolPublicationStore grants = new ToolPublicationStore(jdbc, manager, sessions,
                mock(ToolExecutionRepository.class), mock(RuntimeBindingRepository.class),
                new ToolPublicationStore.Capacity(1024L * 1024 * 1024,
                        1024L * 1024 * 1024, 1024L * 1024 * 1024, 4));
        ToolPublicationDataStore data = new ToolPublicationDataStore(jdbc, manager, grants,
                sessions, mock(ToolPublicationObjectStore.class), Duration.ofSeconds(10),
                Duration.ofSeconds(5), new ToolPublicationDataStore.VerificationBudget(
                        1024 * 1024, Duration.ofMinutes(25)));
        ToolPublicationController controller = new ToolPublicationController(grants, data,
                new ToolPublicationAdmissionStore(jdbc, manager, sessions, data), properties);
        mvc = MockMvcBuilders.standaloneSetup(controller)
                .setCustomArgumentResolvers(new TenantContextArgumentResolver())
                .setControllerAdvice(new ApiExceptionHandler())
                .addFilters(new TenantContextFilter(new ObjectMapper()))
                .build();
    }

    // 【補足】ルートごとのリクエストを組み立てる。/finished は GET、それ以外は POST。
    // テナントヘッダー・書き込み権トークンヘッダー・workspaceId パラメーターを共通で付ける。
    private MockHttpServletRequestBuilder publicationRequest(String route, String token) {
        MockHttpServletRequestBuilder request = "/finished".equals(route)
                ? get(PUBLICATION_URL + route) : post(PUBLICATION_URL + route);
        if ("/admissions/prepare".equals(route)) {
            request.header("X-Qwen-Managed-Writer-Id", "writer")
                    .header("X-Qwen-Managed-Writer-Generation", 1)
                    .content("{\"schemaVersion\":1}");
        } else if ("/range".equals(route)) {
            request.content("{\"manifestRef\":{},\"expectedIdentity\":{},"
                    + "\"streamId\":\"stdout\",\"offset\":0,\"length\":1}");
        }
        return request.header(TenantContextFilter.HEADER, TENANT)
                .header(ManagedSessionStoreModels.WRITER_TOKEN_HEADER, token)
                .param("workspaceId", WORKSPACE)
                .contentType(MediaType.APPLICATION_JSON);
    }
}
