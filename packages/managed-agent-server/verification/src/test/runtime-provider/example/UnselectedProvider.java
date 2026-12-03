package example;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory;

import java.util.List;
import java.util.Set;

// 【補足】このファイルの役割: 「選択されていないプロバイダーには一切触れない」ことを保証するための番兵（sentinel）フィクスチャ。
// FixtureProvider と同じ fixture-provider.jar に入り、ServiceLoader で一緒に発見される
// （RuntimeProviderPluginsTest.java の buildIndependentPlugin() で META-INF/services に両方登録）。
// 設定で選ばれるのは "fixture-http" なので、本体のレジストリが種別 "unselected" の validate / preflight / create を
// 呼んではいけない。もし呼ばれたら各メソッドが AssertionError を投げてテストが失敗し、
// 「発見された全プロバイダーを無差別に初期化・検証してしまう」回帰を検出できる。
public final class UnselectedProvider implements RuntimeProviderFactory {
    @Override
    public Set<String> kinds() {
        return Set.of("unselected");
    }

    @Override
    public void validate(ManagedAgentSettings settings) {
        throw new AssertionError("Unselected configuration was validated");
    }

    @Override
    public List<Check> preflight(ManagedAgentSettings settings) {
        throw new AssertionError("Unselected preflight was executed");
    }

    @Override
    public RuntimeProvisioner create(ManagedAgentSettings settings, RuntimeTransport transport,
            RuntimeProviderDependencies dependencies) {
        throw new AssertionError("Unselected provider was initialized");
    }
}
