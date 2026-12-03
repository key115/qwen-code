package example;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory;

import java.net.URI;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

// 【補足】このファイルの役割: Runtime Broker の「ランタイムプロバイダー」プラグイン SPI
// （RuntimeProviderFactory）を、本体とは独立した外部 JAR として実装できることを確かめるためのテスト用フィクスチャ。
// - verification/src/test/java/.../config/runtime/RuntimeProviderPluginsTest.java の buildIndependentPlugin() が
//   このソースを contracts モジュールのクラスだけをクラスパスにして実行時コンパイルし、fixture-provider.jar に詰める。
//   META-INF/services に登録されるので、本体は java.util.ServiceLoader で発見する（Java 標準のプラグイン機構）。
// - 同テストの independentJarSuppliesOptionsPreflightAndBrokerLifecycle() が、設定バインド・プリフライト診断・
//   Broker の生成/終了でこのクラスが期待どおり呼ばれたかを、下の static フィールドで確認する。
// - 実際のサンドボックスやリモート環境は起動せず、固定値のリース（RuntimeLease）を返すだけのダミー実装。
public final class FixtureProvider implements RuntimeProviderFactory {
    // 【補足】テストから検証するための観測用カウンタ/値。テストは別 ClassLoader 経由でリフレクション
    // （getField(...).getInt(null)）で読むため public static にしている。
    // created: create() の呼び出し回数 / closed: プロビジョナーの close() 回数 / endpoint: 受け取った設定値。
    public static int created;
    public static int closed;
    public static String endpoint;

    // 【補足】このファクトリーが担当するプロビジョナー種別名。設定 runtime-broker.provisioner に
    // "fixture-http" が指定されたときだけ、レジストリがこのファクトリーを選ぶ。
    @Override
    public Set<String> kinds() {
        return Set.of("fixture-http");
    }

    // 【補足】設定検証。プロバイダー固有オプション（provider-options、Map としてバインドされる任意キー）に
    // endpoint が無ければ起動を失敗させる。テストでは provider-options.endpoint を与えて通過させる。
    @Override
    public void validate(ManagedAgentSettings settings) {
        if (!settings.getRuntimeBroker().getProviderOptions().containsKey("endpoint")) {
            throw new IllegalStateException("Fixture endpoint is required");
        }
    }

    // 【補足】起動前診断（プリフライト）にプロバイダー独自の診断項目を 1 件追加する。
    // テストは結果文字列に "fixture-diagnostic" / "status=WARN" / メッセージ / 対処法が含まれることを確認し、
    // 本体のプリフライト出力に外部プラグインの診断が合流することを検証している。
    @Override
    public List<Check> preflight(ManagedAgentSettings settings) {
        return List.of(new Check("fixture-diagnostic", Status.WARN, "fixture check was executed", "fixture remedy"));
    }

    @Override
    public RuntimeProvisioner create(ManagedAgentSettings settings, RuntimeTransport transport,
            RuntimeProviderDependencies dependencies) {
        // 【補足】Broker（EmbeddedRuntimeBroker）生成時に 1 回呼ばれる想定。受け取った設定と呼び出し回数を記録し、
        // 匿名クラス（Java の anonymous inner class）で RuntimeProvisioner を返す。
        endpoint = settings.getRuntimeBroker().getProviderOptions().get("endpoint");
        created++;
        return new RuntimeProvisioner() {
            @Override
            public String kind() {
                return "fixture-http";
            }

            // 【補足】ランタイム割り当て要求に対し、実環境を作らず即座に完了済みの CompletableFuture で
            // 固定のリース（ランタイム ID・接続先 URI・トークン・リース ID・世代番号 1）を返す。
            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                return CompletableFuture.completedFuture(new RuntimeLease("fixture-runtime", URI.create(endpoint),
                        "fixture-token", "fixture-lease", 1));
            }

            // 【補足】Broker の close 時に呼ばれる。テストは Broker を try-with-resources で閉じた後に closed == 1 を確認する。
            @Override
            public void close() {
                closed++;
            }
        };
    }
}
