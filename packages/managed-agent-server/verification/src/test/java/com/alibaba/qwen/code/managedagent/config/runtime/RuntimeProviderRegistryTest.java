package com.alibaba.qwen.code.managedagent.config.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalRuntimeProviderFactory;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory;
import org.junit.jupiter.api.Test;

import java.net.URLClassLoader;
import java.util.List;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: RuntimeProviderRegistry（種別名 → RuntimeProviderFactory の対応を管理し、
// ServiceLoader でプロバイダーを発見するクラス）の発見方法とエラー処理を検証するテスト。
// ClassLoader の選び方を誤ると、Spring Boot の fat JAR やスレッドプールのスレッドなど
// コンテキストローダーが異なる環境でプロバイダーが見つからなくなるため、その点を重点的に確認している。
class RuntimeProviderRegistryTest {
    // 【補足】呼び出しスレッドのコンテキスト ClassLoader が何も見えない空のローダー（親 null）でも、
    // Registry 自身を定義したローダー経由でプロバイダー（external-workspace）を発見できることを検証する。
    @Test
    void discoversApplicationProvidersEvenWhenTheCallingThreadCannotSeeThem() {
        Thread thread = Thread.currentThread();
        ClassLoader previous = thread.getContextClassLoader();
        thread.setContextClassLoader(new ClassLoader(null) { });
        try {
            assertThat(new RuntimeProviderRegistry().require("external-workspace"))
                    .isInstanceOf(ExternalRuntimeProviderFactory.class);
        } finally {
            thread.setContextClassLoader(previous);
        }
    }

    // 【補足】Registry クラスを別の URLClassLoader（defining）で定義し直した場合、発見されたファクトリーも
    // システムローダーではなくその defining ローダーから読み込まれることを検証する（ローダーの取り違え防止）。
    @Test
    void discoversThroughItsDefiningLoaderRatherThanTheSystemLoader() throws Exception {
        try (var defining = new URLClassLoader(RuntimeProviderLoaders.testClasspath(),
                ClassLoader.getPlatformClassLoader())) {
            RuntimeProviderLoaders.withContextLoader(new ClassLoader(null) { }, () -> {
                var registry = defining.loadClass(RuntimeProviderRegistry.class.getName())
                        .getConstructor().newInstance();
                var factory = registry.getClass().getMethod("require", String.class)
                        .invoke(registry, "external-workspace");
                assertThat(factory.getClass().getClassLoader()).isSameAs(defining);
            });
        }
    }

    // 【補足】ファクトリーが作ったプロバイダーの kind() が設定した種別と食い違う場合、エラーにするだけでなく
    // 作ってしまったプロバイダーを close してリソースを漏らさないことを検証する（Mockito の verify で close 呼び出しを確認）。
    @Test
    void closesAProviderWhoseIdentityDiffersFromTheConfiguredKind() {
        var settings = new ManagedAgentProperties();
        settings.getRuntimeBroker().setProvisioner("expected");
        var factory = mock(RuntimeProviderFactory.class);
        var provider = mock(RuntimeProvisioner.class);
        when(factory.kinds()).thenReturn(Set.of("expected"));
        when(factory.create(settings, null, null)).thenReturn(provider);
        when(provider.kind()).thenReturn("different");
        assertThatThrownBy(() -> new RuntimeProviderRegistry(List.of(factory)).create(settings, null, null))
                .hasMessageContaining("kind differs from configured kind: expected");
        org.mockito.Mockito.verify(provider).close();
    }

    // 【補足】(1) 未登録の種別を require すると "not installed" で失敗すること、
    // (2) 同じ種別を名乗るファクトリーが 2 つあれば Registry 構築時に "Duplicate" で失敗すること、を検証する。
    // verifyNoMoreInteractions で kinds() 以外（create など）が一切呼ばれていない＝プロバイダーを生成していないことも確認する。
    @Test
    void rejectsMissingAndDuplicateKindsWithoutCreatingProviders() {
        assertThatThrownBy(() -> new RuntimeProviderRegistry(List.of()).require("missing"))
                .hasMessageContaining("not installed: missing");
        var first = mock(RuntimeProviderFactory.class);
        var second = mock(RuntimeProviderFactory.class);
        when(first.kinds()).thenReturn(Set.of("same"));
        when(second.kinds()).thenReturn(Set.of("same"));
        assertThatThrownBy(() -> new RuntimeProviderRegistry(List.of(first, second)))
                .hasMessageContaining("Duplicate Runtime provider kind: same");
        org.mockito.Mockito.verify(first).kinds();
        org.mockito.Mockito.verify(second).kinds();
        verifyNoMoreInteractions(first, second);
    }
}
