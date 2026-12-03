package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.api.TenantContextFilter;
import com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy;
import org.junit.jupiter.api.Test;
import org.springframework.boot.autoconfigure.AutoConfigurations;
import org.springframework.boot.autoconfigure.jackson.JacksonAutoConfiguration;
import org.springframework.boot.autoconfigure.task.TaskSchedulingAutoConfiguration;
import org.springframework.boot.autoconfigure.web.servlet.WebMvcAutoConfiguration;
import org.springframework.boot.test.context.runner.WebApplicationContextRunner;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

// 【補足】このファイルの役割: managed-agent をホストの Web アプリに組み込み、さらに内部 API
// （ManagedAgentInternalConfiguration: Harness からのコールバックを受ける /internal/managed-session-store/...）
// も載せた構成の結合テスト。WebApplicationContextRunner で Web 用の小さなコンテキストを起動し、
// MockMvc（実サーバーを立てずに HTTP リクエストを模擬する Spring のテスト機能）でルートを叩く。
// 確認すること: 内部 API の認証（書き込みトークン）、ホストの JSON 設定（SNAKE_CASE）やルートを壊さないこと、
// 必要な内部ルートが登録されていること。
class ManagedAgentInternalEmbeddingTest {
    // 【補足】ホスト側は spring.jackson.property-naming-strategy=SNAKE_CASE（JSON のキーを snake_case にする）を設定。
    // managed-agent の内部 API は camelCase のままで、ホストの応答は snake_case のまま、という両立を検証するため。
    private WebApplicationContextRunner runner() {
        return new WebApplicationContextRunner()
                .withConfiguration(AutoConfigurations.of(JacksonAutoConfiguration.class,
                        TaskSchedulingAutoConfiguration.class, WebMvcAutoConfiguration.class,
                        org.springframework.boot.autoconfigure.http.HttpMessageConvertersAutoConfiguration.class))
                .withUserConfiguration(ManagedAgentConfiguration.class, ManagedAgentInternalConfiguration.class, Host.class)
                .withPropertyValues("qwen.managed-agent.datasource.url=jdbc:h2:mem:internal-" + UUID.randomUUID()
                                + ";MODE=MySQL;DATABASE_TO_LOWER=TRUE;DB_CLOSE_DELAY=-1",
                        "qwen.managed-agent.session-store.enabled=true",
                        "spring.jackson.property-naming-strategy=SNAKE_CASE");
    }

    // 【補足】binding-key（内部コールバックの認証鍵）を設定しないまま内部 API を組み込むと、起動失敗にする。
    @Test
    void refusesUnboundCallbacks() {
        runner().run(context -> {
            assertThat(context).hasFailed();
            assertThat(context.getStartupFailure()).hasStackTraceContaining("Embedded callbacks require");
        });
    }

    // 【補足】1. ホストの /host は従来どおり snake_case（host_value）で応答する。
    // 2. 内部 API の書き込み権取得（writers:acquire）は、偽造トークンなら 4xx、WriterCredentialPolicy が発行した
    //    正規トークンなら 200 で writerGeneration（camelCase）を返す。
    // 3. 公開 API のコントローラー（managedAgentController）は組み込み時には登録されない。
    @Test
    void authenticatesInternalWriterAndPreservesHostSerializationAndAdvice() {
        runner().withPropertyValues("qwen.managed-agent.session-store.binding-key=" + "k".repeat(32)).run(context -> {
            assertThat(context).hasNotFailed();
            var mvc = MockMvcBuilders.webAppContextSetup(context)
                    .addFilters(context.getBean(TenantContextFilter.class)).build();
            mvc.perform(get("/host")).andExpect(status().isOk()).andExpect(jsonPath("$.host_value").value("host"));
            String endpoint = "/internal/managed-session-store/v1/sessions/session/writers:acquire";
            String body = "{\"workspaceId\":\"workspace\",\"writerId\":\"writer\",\"leaseMillis\":30000}";
            mvc.perform(post(endpoint).header("X-Qwen-Tenant-Id", "tenant")
                            .header("X-Qwen-Managed-Writer-Token", "forged").contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().is4xxClientError());
            String token = context.getBean(WriterCredentialPolicy.class).issue("tenant", "workspace", "session");
            mvc.perform(post(endpoint).header("X-Qwen-Tenant-Id", "tenant")
                            .header("X-Qwen-Managed-Writer-Token", token).contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.writerGeneration").exists());
            assertThat(context.containsBean("managedAgentController")).isFalse();
        });
    }

    // 【補足】ホストが自分で /v1/agents というパスを使っていても、managed-agent のフィルター等に横取りされず 200 で届く。
    @Test
    void hostPublicRouteMustRemainAccessible() {
        runner().withPropertyValues("qwen.managed-agent.session-store.binding-key=" + "k".repeat(32)).run(context -> {
            var mvc = MockMvcBuilders.webAppContextSetup(context)
                    .addFilters(context.getBean(TenantContextFilter.class)).build();
            mvc.perform(get("/v1/agents")).andExpect(status().isOk());
        });
    }

    @Test
    void mountsTheInternalAutomationRoutesWithBodyValidation() {
        runner().withPropertyValues("qwen.managed-agent.session-store.binding-key=" + "k".repeat(32)).run(context -> {
            assertThat(context).hasNotFailed();
            var mvc = MockMvcBuilders.webAppContextSetup(context)
                    .addFilters(context.getBean(TenantContextFilter.class)).build();
            String token = context.getBean(WriterCredentialPolicy.class).issue("tenant", "workspace", "session");
            String endpoint = "/internal/managed-session-store/v1/sessions/session/automations:list";
            // A body missing writerId must answer the validation 400, not Spring's
            // routing 404: the embedded deployment mounts the automation controller
            // through the explicit @Import (the api package stays out of the scan),
            // and dropping it from that list kills the fixed-interval /loop routes.
            // writerId のない本文には Spring のルーティングによる 404 ではなく、検証エラー 400 を返す必要
            // がある。組み込み構成は api パッケージを走査せず、明示的な @Import で自動化コントローラーを
            // マウントする。このリストから外すと固定間隔の /loop ルートが動作しなくなる。
            String body = "{\"workspaceId\":\"workspace\",\"writerGeneration\":1}";
            mvc.perform(post(endpoint).header("X-Qwen-Tenant-Id", "tenant")
                            .header("X-Qwen-Managed-Writer-Token", token).contentType(MediaType.APPLICATION_JSON).content(body))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.error.code").value("invalid_request"));
        });
    }

    // 【補足】以下はホストアプリを模した最小構成。/host と /v1/agents に応答する独自コントローラーを 1 つだけ持つ。
    record HostResponse(String hostValue) { }

    @Configuration(proxyBeanMethods = false)
    static class Host {
        @Bean
        HostController hostController() {
            return new HostController();
        }
    }

    @RestController
    static class HostController {
        @GetMapping({"/host", "/v1/agents"})
        HostResponse response() {
            return new HostResponse("host");
        }
    }
}
