package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationAdmissionStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationDataStore;
import com.alibaba.qwen.code.managedagent.persistence.ToolPublicationStore;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.ApplicationContext;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.web.bind.annotation.RequestMethod;
import org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping;

import java.util.EnumMap;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

/**
 * The D6 correspondence gate: every handler the module mounts — the public
 * and WebShell controllers plus the conditional internal ones — must match
 * {@link SurfaceRegistry} exactly, so a new route cannot land without an
 * entry (and a removed route cannot leave a stale one). The session-store
 * controller is enabled by property, the way deployments mount it; the
 * tool-publication controller is registered directly here because enabling
 * {@code qwen.managed-agent.tool-publication.enabled} requires a
 * provisioned OSS client and the Runtime Broker store beans, which no test
 * boot supplies — registering the controller mounts the same handler
 * mapping without those deployments. The negative halves of the gate live
 * in {@link SurfaceRegistryGateNegativeTest}.
 *
 * D6 の対応検査。公開・WebShell コントローラーと条件付きの内部コントローラーを含め、モジュールが
 * 登録する全ハンドラーを SurfaceRegistry と完全に一致させる。新規ルートの登録漏れや、
 * 削除したルートの古い登録を防ぐ。Session ストアのコントローラーはデプロイ時と同じくプロパティで
 * 有効化する。ツール公開のコントローラーはここで直接登録する。
 * qwen.managed-agent.tool-publication.enabled を有効にするには、どのテスト環境も用意しない OSS
 * クライアントと Runtime Broker ストアの Bean が必要なためである。
 * 直接登録でも同じハンドラーマッピングを検査できる。異常系は SurfaceRegistryGateNegativeTest
 * で確認する。
 */
@SpringBootTest(properties = {
        "spring.datasource.url=jdbc:h2:mem:surface-gate;MODE=MySQL;"
                + "DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
        "spring.datasource.driver-class-name=org.h2.Driver",
        "spring.datasource.username=sa",
        "spring.datasource.password=",
        "qwen.managed-agent.harness.enabled=false",
        "qwen.managed-agent.session-store.enabled=true",
        "qwen.managed-agent.client-files.enabled=true",
        "qwen.managed-agent.harness.pool.enabled=true",
        "qwen.managed-agent.harness-pull.enabled=true",
        "qwen.managed-agent.tool-publication.entry-concurrency=4"
})
@Import(SurfaceRegistryGateTest.ExtraControllers.class)
class SurfaceRegistryGateTest {
    static final String MODULE_PREFIX =
            "com.alibaba.qwen.code.managedagent.";

    @Autowired
    private ApplicationContext context;

    @Test
    void mountedHandlersMatchTheRegistryExactly() {
        Set<String> mounted = moduleRoutes(context);
        assertThat(mounted).isNotEmpty();
        assertThat(drift(mounted)).isEmpty();
        assertThat(mounted).hasSameSizeAs(SurfaceRegistry.values());
    }

    // The acceptance walk keys the dual-purpose events route off its
    // first capability; that order is EnumSet's ordinal iteration, so the
    // declaration order of Capability is load-bearing here.
    // 二つの用途を持つイベントルートについて、受け入れテストは先頭の機能で処理を決める。その順序は
    // EnumSet の列挙定数順なので、ここでは Capability の宣言順が意味を持つ。
    @Test
    void theDualPurposeEventsRouteLeadsWithTurnSubmit() {
        assertThat(SurfaceRegistry.PUBLIC_TURN_EVENTS.capabilities()
                .iterator().next())
                .isEqualTo(SurfaceRegistry.Capability.TURN_SUBMIT);
    }

    @Test
    void fileReadsDeclareWorkspaceGrantOwnershipRatherThanSessionOrDaemonOwnership() {
        assertThat(SurfaceRegistry.WEBSHELL_WORKSPACE_FILES_QUERY.ruleClass())
                .isEqualTo(SurfaceRegistry.RuleClass.WORKSPACE_FILES);
        assertThat(SurfaceRegistry.WEBSHELL_WORKSPACE_FILES_READ.ruleClass())
                .isEqualTo(SurfaceRegistry.RuleClass.WORKSPACE_FILES);
        assertThat(SurfaceRegistry.WEBSHELL_WORKSPACE_FILES_UPLOAD.ruleClass())
                .isEqualTo(SurfaceRegistry.RuleClass.WORKSPACE_FILES);
        assertThat(SurfaceRegistry.WEBSHELL_WORKSPACE_FILES_UPLOAD_QUERY.ruleClass())
                .isEqualTo(SurfaceRegistry.RuleClass.WORKSPACE_FILES);
    }

    @Test
    void capabilityTwinsShareOneRuleClass() {
        Map<SurfaceRegistry.Capability, SurfaceRegistry.RuleClass> classes =
                new EnumMap<>(SurfaceRegistry.Capability.class);
        Map<String, String> drift = new TreeMap<>();
        for (SurfaceRegistry entry : SurfaceRegistry.values()) {
            for (SurfaceRegistry.Capability capability
                    : entry.capabilities()) {
                SurfaceRegistry.RuleClass previous =
                        classes.putIfAbsent(capability, entry.ruleClass());
                if (previous != null && previous != entry.ruleClass()) {
                    drift.put("capability " + capability + " is "
                            + previous + " but route " + entry.routeKey()
                            + " declares " + entry.ruleClass(), "");
                }
            }
        }
        assertThat(drift).isEmpty();
    }

    /**
     * Every (method, template) pair a module-owned controller mounts, from
     * every {@link RequestMappingHandlerMapping} in the application.
     *
     * アプリケーション内のすべての RequestMappingHandlerMapping から、モジュール所有のコントローラー
     * が登録する（メソッド、テンプレート）の組を列挙する。
     */
    static Set<String> moduleRoutes(ApplicationContext context) {
        Set<String> routes = new TreeSet<>();
        for (String name : context.getBeanNamesForType(
                RequestMappingHandlerMapping.class)) {
            RequestMappingHandlerMapping mapping = context.getBean(name,
                    RequestMappingHandlerMapping.class);
            mapping.getHandlerMethods().forEach((info, handler) -> {
                if (!handler.getBeanType().getName()
                        .startsWith(MODULE_PREFIX)) {
                    return;
                }
                for (String pattern : info.getPatternValues()) {
                    Set<RequestMethod> methods =
                            info.getMethodsCondition().getMethods();
                    if (methods.isEmpty()) {
                        // An untyped @RequestMapping mounts every HTTP
                        // method; without the sentinel the handler lands in
                        // neither set and the bijection passes silently.
                        // HTTP メソッドを指定しない @RequestMapping はすべてのメソッドを登録する。
                        // 番兵値がなければこのハンドラーはどちらの集合にも入らず、一対一対応の検査が誤って成功
                        // する。
                        routes.add("* " + pattern);
                        continue;
                    }
                    for (RequestMethod method : methods) {
                        routes.add(method.name() + " " + pattern);
                    }
                }
            });
        }
        return routes;
    }

    /**
     * The exact-bijection arm both the positive and the negative tests
     * assert on; every key names the offending route so the failure points
     * at the route, not the count.
     *
     * 正常系・異常系の双方が確認する厳密な一対一対応。それぞれのキーが不一致のルートを示すため、
     * 失敗時には件数でなく該当ルートを特定できる。
     */
    static Map<String, String> drift(Set<String> mounted) {
        Map<String, String> drift = new TreeMap<>();
        Set<String> registered = new TreeSet<>();
        for (SurfaceRegistry entry : SurfaceRegistry.values()) {
            if (!registered.add(entry.routeKey())) {
                drift.put("route " + entry.routeKey() + " is registered"
                        + " twice in SurfaceRegistry", "");
            }
            if (!mounted.contains(entry.routeKey())) {
                drift.put("route " + entry.routeKey() + " is registered"
                        + " but no controller mounts it (entry "
                        + entry.name() + ")", "");
            }
        }
        for (String route : mounted) {
            if (!registered.contains(route)) {
                drift.put("route " + route + " is mounted by a controller"
                        + " but missing from SurfaceRegistry", "");
            }
        }
        return drift;
    }

    @TestConfiguration
    static class ExtraControllers {
        @Bean
        ToolPublicationController surfaceGateToolPublication(
                ManagedAgentProperties properties) {
            return new ToolPublicationController(
                    mock(ToolPublicationStore.class),
                    mock(ToolPublicationDataStore.class),
                    mock(ToolPublicationAdmissionStore.class), properties);
        }

        // The channel adapter controller is conditional on
        // qwen.managed-agent.channels.enabled, which requires an isolated
        // internal listener this boot does not provision; registering the
        // controller mounts the same handler mapping without the deployment.
        // チャネルアダプターのコントローラーは qwen.managed-agent.channels.enabled に依存し、専用の内部
        // リスナーが必要だが、このテストではそれを用意しない。コントローラーを直接登録することで、
        // 同じハンドラーマッピングをデプロイ環境なしで検査する。
        @Bean
        ManagedChannelAdapterController surfaceGateChannelAdapter() {
            return new ManagedChannelAdapterController(
                    mock(com.alibaba.qwen.code.managedagent.channel
                            .ManagedChannelService.class),
                    mock(com.alibaba.qwen.code.managedagent.channel
                            .ManagedPrWatchService.class));
        }

        @Bean
        TerminalTicketController surfaceGateTerminalTicket() {
            return new TerminalTicketController(
                    mock(com.alibaba.qwen.code.managedagent.workspace.runtime
                            .WorkspaceTerminalRelayService.class),
                    mock(TerminalTicketStore.class));
        }
    }
}
