package com.alibaba.qwen.code.managedagent.config;

import com.alibaba.qwen.code.managedagent.event.MessageMaterializer;
import com.alibaba.qwen.code.managedagent.persistence.ManagedToolResultProjector;
import com.alibaba.qwen.code.managedagent.session.ActionResponseCoordinator;
import com.alibaba.qwen.code.managedagent.session.HarnessCoordinator;
import com.alibaba.qwen.code.managedagent.session.HostedCleanupRetryCoordinator;
import com.alibaba.qwen.code.managedagent.session.SessionLifecycleCoordinator;
import com.alibaba.qwen.code.managedagent.session.WakeRecovery;
import com.alibaba.qwen.code.managedagent.workspace.ChildResultRelay;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.boot.test.system.CapturedOutput;
import org.springframework.boot.test.system.OutputCaptureExtension;
import org.springframework.context.annotation.Configuration;
import org.springframework.scheduling.annotation.Scheduled;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: ManagedAgentProperties（server の config パッケージ。qwen.managed-agent.* の設定を
// まとめて受け取る @ConfigurationProperties クラス）の単体テスト。大きく分けて次を検証する:
//   1. 設定値のバインド（application.yml の既定値・環境変数による上書き・Duration の単位など）
//   2. 起動時検証 validateWorkspaceFiles() / validateForPreflight(): 矛盾した設定や範囲外の値なら
//      IllegalStateException で起動を止める（後から実行時に黙って失敗するのを防ぐ「フェイルファスト」）
//   3. ドキュメント（README）や @Scheduled の設定キーと、実際のプロパティ定義との整合性（リフレクションで走査）
// ApplicationContextRunner で小さな Spring コンテキストを起動して実際のバインドを確かめるテストと、
// new ManagedAgentProperties() に直接値を入れて検証メソッドを呼ぶテストが混在している。
public class ManagedAgentPropertiesTest {
    private static final String DURABLE_KEY = "qwen.managed-agent.runtime-broker.durable-local-process";
    private static final String TRUSTED_KEY =
            "qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery";

    // 【補足】action-parking（承認待ちのアクションを保留して後で再開する機能）は、再開に使う wake-dispatch が
    // 無効だと保留したまま二度と起きない。そのため両方が有効でなければ起動時に拒否する。
    // MockEnvironment は Spring の Environment（設定値の取得元）をテスト用に差し替えるもの。
    @Test
    void actionParkingRequiresWakeDispatchAtStartup() {
        var environment = new org.springframework.mock.env.MockEnvironment()
                .withProperty("qwen.managed-agent.action-parking.enabled", "true");
        var properties = new ManagedAgentProperties();
        properties.setEnvironment(environment);
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("wake-dispatch.enabled");

        environment.setProperty("qwen.managed-agent.wake-dispatch.enabled", "true");
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    // 【補足】実際の Spring バインドの確認:
    // - service-user の前後の空白は除去、リスト（model-catalog[0]）や入れ子（harness.load-timeout）もバインドされる
    // - load-timeout=12 は秒、scan-delay=1200 はミリ秒として解釈される（フィールドごとの既定単位の違い）
    // - harness-credentials-applied / harness-broker-url は内部状態なので、設定ファイルから書き換えられない
    //   （外部から偽の値を注入されないこと）
    @Test
    void generatedAccessorsKeepNestedBindingAndInternalStatePrivate() {
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .withPropertyValues(
                        "qwen.managed-agent.service-user=  worker  ",
                        "qwen.managed-agent.model-catalog[0].model-id=model-one",
                        "qwen.managed-agent.model-catalog[0].label=Model One",
                        "qwen.managed-agent.harness.enabled=false",
                        "qwen.managed-agent.harness.load-timeout=12",
                        "qwen.managed-agent.automation.scan-delay=1200",
                        "qwen.managed-agent.runtime-broker.retention.batch-size=42",
                        "qwen.managed-agent.harness-credentials-applied=true",
                        "qwen.managed-agent.harness-broker-url=http://untrusted")
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    var properties = started.getBean(ManagedAgentProperties.class);
                    assertThat(properties.getServiceUser()).isEqualTo("worker");
                    assertThat(properties.getModelCatalog()).singleElement().satisfies(model -> {
                        assertThat(model.getModelId()).isEqualTo("model-one");
                        assertThat(model.getLabel()).isEqualTo("Model One");
                    });
                    assertThat(properties.getHarness().getLoadTimeout()).isEqualTo(Duration.ofSeconds(12));
                    assertThat(properties.getAutomation().getScanDelay()).isEqualTo(Duration.ofMillis(1200));
                    assertThat(properties.getRuntimeBroker().getRetention().getBatchSize()).isEqualTo(42);
                    assertThat(properties.harnessCredentialsApplied()).isFalse();
                    assertThat(properties.harnessBrokerUrl()).isEmpty();
                });
    }

    // 【補足】手書きの getter/setter の振る舞いを確認する:
    // - null や空白の正規化（service-user は空文字、内部リスナーの空白アドレスは 127.0.0.1）
    // - model-catalog・allowed-actors は防御的コピー（渡したリストを後で clear しても影響しない）
    // - workspace-mounts は渡したリストをそのまま共有し、ssh.nodes は別インスタンスにコピーする
    @Test
    void customAccessorsKeepNormalizationCopiesAndSharedCollections() {
        var properties = new ManagedAgentProperties();
        properties.setServiceUser(null);
        assertThat(properties.getServiceUser()).isEmpty();
        properties.setServiceUser("  worker  ");
        assertThat(properties.getServiceUser()).isEqualTo("worker");
        properties.getInternalServer().setAddress("  ");
        assertThat(properties.getInternalServer().getAddress()).isEqualTo("127.0.0.1");

        var model = new ManagedAgentProperties.ModelOption();
        model.setModelId("model-one");
        var catalog = new ArrayList<>(List.of(model));
        properties.setModelCatalog(catalog);
        catalog.clear();
        assertThat(properties.getModelCatalog()).containsExactly(model);
        var actors = new ArrayList<>(List.of("actor"));
        properties.getExtensions().setAllowedActors(actors);
        actors.clear();
        assertThat(properties.getExtensions().getAllowedActors()).containsExactly("actor");

        var mounts = new ArrayList<ManagedAgentProperties.RuntimeBroker.WorkspaceMount>();
        properties.getRuntimeBroker().setWorkspaceMounts(mounts);
        assertThat(properties.getRuntimeBroker().getWorkspaceMounts()).isSameAs(mounts);
        var nodes = new ArrayList<SshRuntimeSettings.Node>();
        properties.getRuntimeBroker().getSsh().setNodes(nodes);
        assertThat(properties.getRuntimeBroker().getSsh().getNodes()).isNotSameAs(nodes).isEmpty();
    }

    // 【補足】ワークスペースファイル機能 + ランタイムブローカーの組み合わせでは、新規のローカル取り込みや
    // マウントが無くても、検証済みワークスペース復旧（verified-workspace-recovery）が有効なら起動できる
    // （過去に取り込んだものを解決できるため）。それも無効だと使えるファイル源が無いので拒否する。
    @Test
    public void verifiedFileRuntimeCanResolvePersistedImportsWithNewImportsDisabled() {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getHarness().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true);
        assertThat(properties.getRuntimeBroker().isLocalDirectoryImportEnabled()).isFalse();
        assertThat(properties.getRuntimeBroker().getWorkspaceMounts()).isEmpty();
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
        properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(false);
        assertThatThrownBy(properties::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class);
    }

    @Test
    void clientFilesEnabledWithoutADerivableRelayUrlFailsTheBoot() {
        var properties = new ManagedAgentProperties();
        properties.getClientFiles().setEnabled(true);
        // No relay-url and no environment to derive one from: the boot must
        // refuse rather than answer 503 on every registration silently.
        // relay-url がなく、そこから URL を導出できる環境設定もない場合、登録のたびに黙って 503
        // を返すのでなく起動時に拒否する必要がある。
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("client-files.relay-url");
        properties.getClientFiles().setRelayUrl("http://127.0.0.1:4170");
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    // 【補足】client-files の relay-url を明示しなくても、内部リスナーのポート（4170）があれば
    // http://127.0.0.1:4170 を自動的に導出して起動できる。
    @Test
    void clientFilesRelayUrlDerivesFromTheInternalListener() {
        var properties = new ManagedAgentProperties();
        properties.setEnvironment(new org.springframework.mock.env.MockEnvironment());
        properties.getInternalServer().setPort(4170);
        properties.getClientFiles().setEnabled(true);
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
        assertThat(properties.getClientFiles().getRelayUrl()).isEqualTo("http://127.0.0.1:4170");
    }

    @Test
    void clientFilesNumericSettingsAreRangeCheckedAtBoot() {
        var properties = new ManagedAgentProperties();
        properties.getClientFiles().setEnabled(true);
        properties.getClientFiles().setRelayUrl("http://127.0.0.1:4170");
        // A zero queue-depth would refuse every admission and silently disable
        // the feature; the boot must refuse it instead.
        // キューの深さが 0 ならすべての受付を拒否し、機能が暗黙に無効になる。この値は起動時に拒否する
        // 必要がある。
        properties.getClientFiles().setQueueDepth(0);
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("queue-depth");
        properties.getClientFiles().setQueueDepth(32);
        properties.getClientFiles().setMaxPayloadBytes(0);
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("max-payload-bytes");
        properties.getClientFiles().setMaxPayloadBytes(61440);
        properties.getClientFiles().setRequestTtl(java.time.Duration.ZERO);
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("request-ttl");
        properties.getClientFiles().setRequestTtl(java.time.Duration.ofSeconds(25));
        properties.getClientFiles().setBindingTtl(java.time.Duration.ofSeconds(-1));
        assertThatThrownBy(properties::validateWorkspaceFiles)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("binding-ttl");
        properties.getClientFiles().setBindingTtl(java.time.Duration.ofHours(8));
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    // 【補足】preflight（起動前チェック、validateForPreflight()）の順序の確認。外部ランタイム（external-scratch）を
    // 選んだ場合の検証は、Harness 認証情報ファイルを読み込んだ「後」の値で行う必要がある。
    // ファイル内の能力ダイジェストが大文字（SHA256:AAA...）なら外部ランタイム側の形式チェックで拒否、
    // 小文字なら通る。読み込み前に検証すると、ダイジェストが空のまま判定してしまう。
    @Test
    void preflightValidatesTheSelectedProviderAfterLoadingHarnessCredentials(@TempDir Path directory) throws Exception {
        for (String digest : List.of("SHA256:" + "A".repeat(64), "sha256:" + "a".repeat(64))) {
            var properties = new ManagedAgentProperties();
            Path file = Files.writeString(directory.resolve("harness.env"), "QWEN_SERVER_TOKEN=" + "a".repeat(64)
                    + "\nQWEN_HOSTED_HARNESS_CAPABILITY_DIGEST=" + digest + "\n");
            properties.getHarness().setEnabled(true);
            properties.getHarness().setCredentialsFile(file.toString());
            properties.getSessionStore().setEnabled(true);
            var broker = properties.getRuntimeBroker();
            broker.setEnabled(true);
            broker.setProvisioner("external-scratch");
            broker.setTrustedLocalRebootRecovery(false);
            broker.setExternalProviderUrl("http://provider.invalid/api");
            broker.setExternalProviderToken("provider-token-for-tests");
            broker.setWorkspaceId("scratch");
            broker.setWorkspaceCwd("/worker/scratch");
            if (digest.startsWith("SHA256:")) {
                assertThatThrownBy(properties::validateForPreflight).isInstanceOf(IllegalStateException.class)
                        .hasMessageContaining("External Runtime Harness capability digest");
            } else {
                assertThatCode(properties::validateForPreflight).doesNotThrowAnyException();
            }
            assertThat(properties.getHarness().getCapabilityDigest()).isEqualTo(digest);
        }
    }

    // 【補足】同梱 application.yml の durable-local-process / trusted-local-reboot-recovery が
    // 「環境変数、無ければ true」と書かれていること、そしてその記述を実際にバインドすると true になることを確認する。
    @Test
    public void applicationYmlBindsTheDurableAndTrustedDefaults() throws java.io.IOException {
        var values = applicationYmlValues();
        // The named contract itself: reverting either fallback flips the
        // binding below red; renaming or typoing either variable shows up here.
        // 名前を含めて契約として確認する。いずれかの代替値を戻せば下のバインド検査が失敗し、どちらかの
        // 変数の改名や誤記も検出する。
        assertThat(values).containsEntry(DURABLE_KEY,
                "${QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS:true}");
        assertThat(values).containsEntry(TRUSTED_KEY,
                "${QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY:true}");
        new ApplicationContextRunner()
                .withPropertyValues(
                        DURABLE_KEY + "=" + values.get(DURABLE_KEY),
                        TRUSTED_KEY + "=" + values.get(TRUSTED_KEY))
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    var broker = started.getBean(ManagedAgentProperties.class)
                            .getRuntimeBroker();
                    assertThat(broker.isDurableLocalProcess()).isTrue();
                    assertThat(broker.isTrustedLocalRebootRecovery()).isTrue();
                });
    }

    // 【補足】ドキュメントに書いた環境変数名で既定値を上書きできることの確認。実行環境の本物の環境変数をコピーし、
    // 対象の 2 つだけ false に差し替えた Map で Spring の systemEnvironment プロパティソースを置き換えてから起動する
    // （テスト実行マシンの環境変数に左右されないようにするため）。
    @Test
    public void theDocumentedEnvNamesOverrideTheYmlDefaults() throws java.io.IOException {
        var values = applicationYmlValues();
        var ambient = new java.util.LinkedHashMap<String, Object>();
        System.getenv().forEach((name, value) -> {
            if (!"QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS".equals(name)
                    && !"QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY".equals(name)) {
                ambient.put(name, value);
            }
        });
        ambient.put("QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS", "false");
        ambient.put("QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY", "false");
        new ApplicationContextRunner()
                .withPropertyValues(
                        DURABLE_KEY + "=" + values.get(DURABLE_KEY),
                        TRUSTED_KEY + "=" + values.get(TRUSTED_KEY))
                .withInitializer(ctx -> ctx.getEnvironment().getPropertySources().replace(
                        "systemEnvironment",
                        new org.springframework.core.env.MapPropertySource("systemEnvironment", ambient)))
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    var broker = started.getBean(ManagedAgentProperties.class)
                            .getRuntimeBroker();
                    assertThat(broker.isDurableLocalProcess()).isFalse();
                    assertThat(broker.isTrustedLocalRebootRecovery()).isFalse();
                });
    }

    private static final String PROVIDER_ID_KEY =
            "qwen.managed-agent.runtime-broker.external-provider-id";
    private static final String REQUEST_TIMEOUT_KEY =
            "qwen.managed-agent.runtime-broker.external-request-timeout";
    private static final String STARTUP_TIMEOUT_KEY =
            "qwen.managed-agent.runtime-broker.external-startup-timeout";

    @Test
    public void applicationYmlBindsTheExternalRuntimeDefaults() throws java.io.IOException {
        var values = applicationYmlValues();
        // The named contract itself: renaming or typoing a variable shows up
        // here, and dropping the '2m' unit flips the startup bind to PT2S
        // instead of PT2M while every duration floor keeps passing.
        // 名前を含めて契約として確認する。変数の改名や誤記を検出するほか、2m の単位が落ちると、
        // すべての期間の下限検査が通っても、起動時のバインドは PT2M でなく PT2S になる。
        assertThat(values).containsEntry(PROVIDER_ID_KEY,
                "${QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_ID:external}");
        assertThat(values).containsEntry(REQUEST_TIMEOUT_KEY,
                "${QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_REQUEST_TIMEOUT:30s}");
        assertThat(values).containsEntry(STARTUP_TIMEOUT_KEY,
                "${QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_STARTUP_TIMEOUT:2m}");
        new ApplicationContextRunner()
                .withPropertyValues(
                        PROVIDER_ID_KEY + "=" + values.get(PROVIDER_ID_KEY),
                        REQUEST_TIMEOUT_KEY + "=" + values.get(REQUEST_TIMEOUT_KEY),
                        STARTUP_TIMEOUT_KEY + "=" + values.get(STARTUP_TIMEOUT_KEY))
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    var broker = started.getBean(ManagedAgentProperties.class)
                            .getRuntimeBroker();
                    assertThat(broker.getExternalProviderId()).isEqualTo("external");
                    assertThat(broker.getExternalRequestTimeout())
                            .isEqualTo(java.time.Duration.ofSeconds(30));
                    assertThat(broker.getExternalStartupTimeout())
                            .isEqualTo(java.time.Duration.ofMinutes(2));
                });
    }

    // 【補足】クラスパス上の application.yml を Spring の YAML ローダーで読み、プレースホルダー（${...}）を
    // 解決しない生の値のまま「キー → 値」の Map にして返すヘルパー。
    private static java.util.Map<String, Object> applicationYmlValues() throws java.io.IOException {
        var loaded = new org.springframework.boot.env.YamlPropertySourceLoader().load(
                "application.yml",
                new org.springframework.core.io.ClassPathResource("application.yml"));
        var values = new java.util.LinkedHashMap<String, Object>();
        for (var source : loaded) {
            var enumerable = (org.springframework.core.env.EnumerablePropertySource<?>) source;
            for (String name : enumerable.getPropertyNames()) {
                values.put(name, enumerable.getProperty(name));
            }
        }
        return values;
    }

    // Retention.maxAge uses DAYS; these fields use MILLIS, and every other
    // Duration field binds suffix-less numbers as seconds.
    // Retention.maxAge は DAYS、ここに挙げるフィールドは MILLIS を使う。ほかのすべての Duration
    // フィールドで単位なしの数値は秒としてバインドする。
    private static final java.util.Set<String> MILLIS_BINDINGS =
            java.util.Set.of(
                    "Auth.allowedDrift",
                    "Events.batchInterval",
                    "Events.materializeInterval",
                    "RuntimeBroker.childWorkspaceGitTimeout",
                    "Retention.scanDelay",
                    "McpParking.idleDuration",
                    "McpParking.scanDelay",
                    "Automation.scanDelay",
                    "Automation.lease",
                    "Automation.lateTolerance",
                    "Automation.lookback");

    // 【補足】ManagedAgentProperties とその入れ子クラスをリフレクションで幅優先にたどり、Duration 型の全フィールドに
    // @DurationUnit（単位なしの数値をどの単位で解釈するか）が付いていて、その値が表（DAYS / MILLIS / SECONDS）と
    // 一致することを確認する。新しいフィールドを足したときの付け忘れを自動で検出するための網羅テスト。
    @Test
    public void everyDurationFieldDeclaresABindingUnit() {
        // A unit-less numeric override binds as milliseconds unless the
        // field declares its unit; this pin keeps the sweep complete for
        // future fields too. getDeclaredClasses() sees direct members only,
        // so walk the graph transitively, starting at the outer class
        // itself (a top-level Duration, or one on a depth-2 type such as
        // RuntimeBroker.WorkspaceMount, must not slip the sweep).
        // フィールドで単位を宣言しなければ、単位のない数値の上書きはミリ秒としてバインドされる。
        // 将来のフィールドも検査に含める。getDeclaredClasses() が返すのは直接のメンバーだけなので、
        // 一番外側のクラス自身を起点にグラフを再帰的にたどる。最上位の Duration も、
        // RuntimeBroker.WorkspaceMount のように深さ 2 の型にあるものも見逃さない。
        var pending = new java.util.ArrayDeque<Class<?>>();
        var seen = java.util.Collections.newSetFromMap(
                new java.util.IdentityHashMap<Class<?>, Boolean>());
        var visited = new java.util.LinkedHashSet<String>();
        pending.add(ManagedAgentProperties.class);
        while (!pending.isEmpty()) {
            Class<?> current = pending.removeFirst();
            if (!seen.add(current)) {
                continue;
            }
            for (java.lang.reflect.Field field : current
                    .getDeclaredFields()) {
                if (field.getType() == java.time.Duration.class) {
                    // Presence is not enough — the declared VALUE is the
                    // binding contract, so each field is pinned against the
                    // table: only the documented millisecond
                    // exceptions expect MILLIS, and flipping
                    // SessionStore.writerLeaseDuration to MILLIS goes red.
                    // 宣言が存在するだけでは足りず、宣言された値がバインドの契約となる。各フィールドを表と照合
                    // し、文書にミリ秒の例外として記載したものだけに MILLIS を期待する。
                    // SessionStore.writerLeaseDuration を MILLIS に切り替えれば検査が失敗する。
                    String name = current.getSimpleName() + "."
                            + field.getName();
                    visited.add(name);
                    var unit = field.getAnnotation(
                            org.springframework.boot.convert.DurationUnit.class);
                    assertThat(unit).as(name).isNotNull();
                    assertThat(unit.value()).as(name).isEqualTo(
                            name.equals("Retention.maxAge")
                                    ? java.time.temporal.ChronoUnit.DAYS
                                    : MILLIS_BINDINGS.contains(name)
                                    ? java.time.temporal.ChronoUnit.MILLIS
                                    : java.time.temporal.ChronoUnit.SECONDS);
                }
            }
            pending.addAll(java.util.List.of(current.getDeclaredClasses()));
        }
        // The walk must not pass vacuously: extracting a group out of
        // the properties class empties it and the millisecond
        // exceptions would go unchecked. 41 is the current field
        // inventory — update it in the same change that adds or
        // removes a Duration field.
        // 対象がなくなって検査が素通りしてはならない。プロパティクラスからグループを切り出すと中身がなく
        // なり、ミリ秒の例外が未検査になり得る。現在のフィールド総数は 41 で、Duration フィールドを
        // 追加・削除する変更でこの値も更新する。
        assertThat(visited).containsAll(MILLIS_BINDINGS).hasSize(41);
    }

    @Test
    public void unitLessNumericOverridesBindInTheDeclaredUnit() {
        // Without @DurationUnit this binds PT0.12S — a 120 ms lease renewed
        // every 20 s invites double execution. The v3 result window is the
        // documented case: a stale milliseconds-style 1800000 meant as 30
        // minutes binds as PT500H, so the suffix is mandatory.
        // Auth.allowedDrift declares MILLIS on purpose: a suffix-less
        // override must keep binding milliseconds — 120000 reads as PT2M,
        // where a SECONDS flip would widen the signature-replay window to
        // PT33H20M and still pass the 1s floor, so this arm goes red if
        // the field flips. Every value here differs from its field
        // default, so a property that silently stops binding goes red too.
        //
        // 日本語
        // @DurationUnit が無いと 120 は PT0.12S（120 ミリ秒）としてバインドされ、20 秒ごとに更新する 120ms の
        // リースでは二重実行を招く。v3 の結果ウィンドウはドキュメントに記載した例で、30 分のつもりで古い
        // ミリ秒形式のまま書いた 1800000 は PT500H になってしまうため、単位の接尾辞は必須である。
        // Auth.allowedDrift は意図的に MILLIS を宣言している: 接尾辞なしの上書きは引き続きミリ秒として
        // バインドされ、120000 は PT2M になる。SECONDS に変わると署名の再送（リプレイ）許容幅が PT33H20M に
        // 広がっても 1 秒の下限検査は通ってしまうので、フィールドの単位が変わればこの部分が失敗するようにしている。
        // ここで使う値はどれもフィールドの既定値と異なるので、プロパティが黙ってバインドされなくなった場合も失敗する。
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.dispatch.lease-duration=120",
                        "qwen.managed-agent.runtime-broker.v3-result-window=1800000",
                        "qwen.managed-agent.auth.allowed-drift=120000",
                        "qwen.managed-agent.events.materialize-interval=250",
                        "qwen.managed-agent.events.batch-interval=150")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(started.getBean(ManagedAgentProperties.class)
                            .getDispatch().getLeaseDuration())
                            .isEqualTo(java.time.Duration.ofSeconds(120));
                    assertThat(started.getBean(ManagedAgentProperties.class)
                            .getRuntimeBroker().getV3ResultWindow())
                            .isEqualTo(java.time.Duration.ofSeconds(1_800_000));
                    assertThat(started.getBean(ManagedAgentProperties.class)
                            .getAuth().getAllowedDrift())
                            .isEqualTo(java.time.Duration.ofMinutes(2));
                    assertThat(started.getBean(ManagedAgentProperties.class)
                            .getEvents().getMaterializeInterval())
                            .isEqualTo(java.time.Duration.ofMillis(250));
                    assertThat(started.getBean(ManagedAgentProperties.class)
                            .getEvents().getBatchInterval())
                            .isEqualTo(java.time.Duration.ofMillis(150));
                });
    }

    // 【補足】秒単位の設定にミリ秒のつもりの値を書いたと思われる場合の起動時警告・拒否を確認する。
    // OutputCaptureExtension は標準出力/ログをキャプチャして CapturedOutput として検査できるようにする JUnit 拡張。
    // 1. 既定値なら警告なし、turn-deadline=1800000 なら警告（設定キー名を含む）
    // 2. approval-timeout の古い値は 24 時間の上限を超えるので起動失敗。メッセージで「300s と書け」と単位規約を示す
    // 3. 既定値の無い公開タイムアウトも、書き方（接尾辞なしの大きな数）で警告
    // 4. 逆方向（分のつもりの 30 → 30 秒）も警告
    @Test
    @ExtendWith(OutputCaptureExtension.class)
    public void
            aMillisecondScaleOverrideWarnsAtStartup(CapturedOutput output) {
        // A bare 1800000 meant as 30 minutes in milliseconds binds PT500H
        // under the seconds convention — the stale-override signature the
        // startup warning names.
        // 30 分を意図してミリ秒で書かれた単位なしの 1800000 は、秒の規約では PT500H としてバインドさ
        // れる。起動警告が指摘する古い上書き設定の特徴である。
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).doesNotContain(
                            "qwen.managed-agent.harness.turn-deadline");
                });
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.harness.turn-deadline=1800000")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).contains(
                            "qwen.managed-agent.harness.turn-deadline");
                });
        // A stale 600000 (10 minutes in milliseconds) for the approval
        // timeout is past the 24h range ceiling, so the sweep runs first
        // and the boot still fails with the range message.
        // 承認タイムアウトの古い値 600000（ミリ秒で 10 分）は 24 時間の上限を超える。走査を先に実行した
        // うえで、起動は引き続き範囲のメッセージで失敗する。
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.harness.approval-timeout=600000")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(failed -> {
                    assertThat(failed).hasFailed()
                            .getFailure().hasRootCauseMessage(
                                    "Hosted approval timeout must be between"
                                            + " 1s and 24h; a suffix-less"
                                            + " number binds as seconds, so"
                                            + " write 300s rather than"
                                            + " 300000");
                    assertThat(output).contains(
                            "qwen.managed-agent.harness.approval-timeout");
                });
        // A stale 300000 (5 minutes in milliseconds) binds PT83H20M: past
        // the 24h ceiling, so the boot refuses and the message itself must
        // carry the unit convention.
        // 古い値 300000（ミリ秒で 5 分）は PT83H20M としてバインドされ、24 時間の上限を超える。
        // 起動を拒否し、メッセージ自体で単位の規約を説明する必要がある。
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.harness.approval-timeout=300000")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(failed -> {
                    assertThat(failed).hasFailed()
                            .getFailure().hasRootCauseMessage(
                                    "Hosted approval timeout must be between"
                                            + " 1s and 24h; a suffix-less"
                                            + " number binds as seconds, so"
                                            + " write 300s rather than"
                                            + " 300000");
                });
        // The required publication deadlines ship no default to compare
        // against; a bare value warns on its written shape like any other.
        // 必須の公開期限には比較できる既定値がない。他の項目と同様、単位なしの値なら記載形式に基づいて
        // 警告する。
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.tool-publication.operation-timeout=1800000")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).contains(
                            "qwen.managed-agent.tool-publication.operation-timeout");
                });
        // The mirror band: a bare 30 meant as minutes binds PT30S, 60x
        // below the 30m default — the direction that settles slow v3 tool
        // results UNKNOWN.
        // 小さすぎる側の判定範囲。分を意図した単位なしの 30 は PT30S としてバインドされ、既定の 30m の
        // 60 分の 1 となる。この方向の誤りは、遅い v3 のツール結果を UNKNOWN で確定させる。
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.runtime-broker.v3-result-window=30")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).contains(
                            "qwen.managed-agent.runtime-broker.v3-result-window");
                });
    }

    // 【補足】警告の判定は値の大きさではなく「書き方」（接尾辞なしの数値か、2s のように単位付きか）が主であることの確認。
    @Test
    @ExtendWith(OutputCaptureExtension.class)
    public void
            theUnitSweepKeysOnTheWrittenShapeNotTheMagnitude(CapturedOutput output) {
        // 600000 binds PT166H40M — only ~333x the 30m default, inside no
        // magnitude band, so the written shape is the only signal that
        // names it stale.
        // 600000 は PT166H40M としてバインドされる。既定の 30m の約 333 倍で、どちらの大きさの判定範囲に
        // も入らない。古い設定だと指摘できる根拠は記載形式だけである。
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.harness.turn-deadline=600000")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).contains(
                            "qwen.managed-agent.harness.turn-deadline=600000");
                });
        // Suffixed overrides never warn, however far below the default
        // they land — these are this repository's own E2E failover
        // settings, which the mirror band used to warn on.
        // 接尾辞を明記した上書き設定は、既定値よりどれだけ小さくても警告しない。ここにあるのは、
        // このリポジトリ自身の E2E フェイルオーバー設定で、以前は小さすぎる側の判定で警告されていた。
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.dispatch.lease-duration=2s",
                        "qwen.managed-agent.dispatch.lease-renew-interval=500ms",
                        "qwen.managed-agent.session-store.writer-lease-duration=1s")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).doesNotContain(
                            "qwen.managed-agent.dispatch.lease-duration");
                    assertThat(output).doesNotContain(
                            "qwen.managed-agent.dispatch.lease-renew-interval");
                    assertThat(output).doesNotContain(
                            "qwen.managed-agent.session-store.writer-lease-duration");
                });
    }

    // 【補足】0 秒（PT0S）は「毎回再検証する」という意味のある正規の設定なので、単位の警告を出さないことを確認する。
    @Test
    @ExtendWith(OutputCaptureExtension.class)
    public void aZeroOverrideStaysOutsideTheSweep(
            CapturedOutput output) {
        // PT0S is the documented per-chunk / per-event re-verification
        // setting; the sweep must never name it.
        // PT0S はチャンクごと、またはイベントごとの再検証を指定する正式な設定で、走査の警告対象にしては
        // ならない。
        new ApplicationContextRunner()
                .withPropertyValues(
                        "qwen.managed-agent.artifacts.read-revalidation-interval=0s",
                        "qwen.managed-agent.events.read-grant-recheck-interval=0s")
                .withUserConfiguration(PropertiesConfiguration.class)
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    assertThat(output).doesNotContain(
                            "read-revalidation-interval");
                    assertThat(output).doesNotContain(
                            "read-grant-recheck-interval");
                });
        // With no Environment the magnitude bands are the fallback, and
        // PT0S satisfies 0 <= default / 10 — only the zero guard keeps it
        // out of the mirror band.
        // Environment がない場合は値の大きさによる判定範囲を使う。PT0S は 0 が既定値の 10 分の 1
        // 以下という条件を満たすので、小さすぎる側の警告から除外するのは 0 専用のガードだけである。
        ManagedAgentProperties plain = new ManagedAgentProperties();
        plain.getArtifacts().setReadRevalidationInterval(
                java.time.Duration.ZERO);
        plain.getEvents().setReadGrantRecheckInterval(
                java.time.Duration.ZERO);
        plain.validateWorkspaceFiles();
        assertThat(output).doesNotContain("read-revalidation-interval");
        assertThat(output).doesNotContain("read-grant-recheck-interval");
    }

    // 【補足】ここからの数テストは、定期実行処理（@Scheduled や設定値で登録するタスク）の周期設定を検査する。
    // @Scheduled(fixedDelayString = "${key:既定値}") は「前回終了から指定時間後に再実行」を設定値で指定する
    // Spring の注釈で、単位なしの数値は timeUnit()（既定ミリ秒）で解釈される。schedulesOn() ヘルパーで
    // クラスのメソッドに付いた @Scheduled を集めて、プレースホルダー・スケジューラー名・単位を確認する。
    @Test
    public void materializeIntervalDrivesTheScheduledCadence() throws java.io.IOException {
        // The typed field is the cadence's only driving source:
        // ManagedArtifactConfiguration.messageMaterializerTask schedules
        // the pass with it on the dedicated single-thread scheduler, and a
        // property-less boot keeps the shipped 100 ms default.
        // 間隔を決めるのは型付きフィールドだけである。
        // ManagedArtifactConfiguration.messageMaterializerTask はこの値で専用の単一
        // スレッドスケジューラーに処理を登録する。プロパティ指定なしの起動では配布時の既定値 100
        // ミリ秒を保つ。
        assertThat(new ManagedAgentProperties().getEvents()
                .getMaterializeInterval())
                .isEqualTo(java.time.Duration.ofMillis(100));
        // A property-less boot never sees the yml, so pin the shipped
        // entry too — it, not the field default, is the deployed
        // cadence.
        // プロパティ指定なしで起動するテストは yml を読まないため、配布時の設定項目も確認する。
        // 実デプロイの間隔を決めるのはこちらの値である。
        assertThat(applicationYmlValues()).containsEntry(
                "qwen.managed-agent.events.materialize-interval", "100ms");
        // An empty fragment matches every schedule attribute on every
        // declared method, so any reintroduced @Scheduled — package-private
        // or repeated — fails here.
        // 空の断片はすべての宣言済みメソッドの全スケジュール属性に一致するため、パッケージ限定メソッド
        // 上のものや繰り返し指定も含め、@Scheduled を再導入すると失敗する。
        assertThat(schedulesOn(MessageMaterializer.class, "")).isEmpty();
    }

    @Test
    public void theProjectionIntervalTicksOnTheArtifactScheduler() {
        // The configuration reference publishes the :1000 fallback as the
        // projection-interval default and reads it as milliseconds, a 1s
        // cadence; @Scheduled reads a bare number as timeUnit() —
        // milliseconds by default — so the placeholder, the scheduler
        // qualifier and the unit are pinned together: adding
        // timeUnit = SECONDS stretches the pass to ~17 minutes and must go
        // red here.
        // 設定リファレンスの :1000 は投影間隔の既定値で、ミリ秒として読むため周期は 1 秒である。
        // @Scheduled は単位なしの数値を timeUnit()（既定はミリ秒）で読むので、プレースホルダー、
        // スケジューラーの修飾子、単位をまとめて確認する。timeUnit = SECONDS を加えると周期が約 17
        // 分になるため、失敗しなければならない。
        var schedules = schedulesOn(ManagedToolResultProjector.class,
                "artifacts.projection-interval");
        assertThat(schedules).hasSize(1).allSatisfy(scheduled -> {
            assertThat(scheduled.fixedDelayString()).isEqualTo(
                    "${qwen.managed-agent.artifacts.projection-interval:1000}");
            assertThat(scheduled.scheduler()).isEqualTo(
                    "managedArtifactScheduler");
            assertThat(scheduled.timeUnit())
                    .isEqualTo(TimeUnit.MILLISECONDS);
        });
    }

    @Test
    public void theChildRelayScanDelayReadsBareNumbersAsMilliseconds() {
        // The third @Scheduled placeholder cadence the README's unit
        // rule names: it has no typed field, so the annotation fallback
        // is the deployed default and the startup sweep can never see
        // an override — placeholder, dedicated scheduler and the
        // millisecond timeUnit are pinned together.
        // README の単位規則で挙げる 3 番目の @Scheduled プレースホルダーによる周期。型付きフィールドが
        // ないため、注釈の代替値がデプロイ時の既定値で、起動時の走査では上書きを検出できない。
        // プレースホルダー、専用スケジューラー、ミリ秒の timeUnit を合わせて確認する。
        var schedules = schedulesOn(ChildResultRelay.class,
                "child-relay.scan-delay");
        assertThat(schedules).hasSize(1).allSatisfy(scheduled -> {
            assertThat(scheduled.fixedDelayString()).isEqualTo(
                    "${qwen.managed-agent.child-relay.scan-delay:2s}");
            assertThat(scheduled.scheduler()).isEqualTo(
                    "childRelayScheduler");
            assertThat(scheduled.timeUnit())
                    .isEqualTo(TimeUnit.MILLISECONDS);
        });
    }

    // 【補足】WakeRecovery（中断された wake を拾い直す定期処理）の @Scheduled が、既定 2s のプレースホルダー・
    // 専用スケジューラー wakeRecoveryScheduler・ミリ秒単位の 3 点セットで宣言されていることを確認する。
    @Test
    public void theWakeRecoveryScanUsesItsDedicatedSchedulerAndMillisecondCadence() {
        assertThat(schedulesOn(WakeRecovery.class, "wake-recovery.scan-delay"))
                .hasSize(1).allSatisfy(scheduled -> {
                    assertThat(scheduled.fixedDelayString()).isEqualTo(
                            "${qwen.managed-agent.wake-recovery.scan-delay:2s}");
                    assertThat(scheduled.scheduler()).isEqualTo("wakeRecoveryScheduler");
                    assertThat(scheduled.timeUnit()).isEqualTo(TimeUnit.MILLISECONDS);
                });
    }

    @Test
    public void theFourScanDelaySchedulesShareOneFallback() throws java.io.IOException {
        // The Dispatch comment claims the four sites read the identical
        // "${...scan-delay:1s}" placeholder; only this pin keeps the claim
        // true when one fallback is retuned without the others. The unit
        // is half of the claim: @Scheduled reads a bare number as
        // timeUnit() — milliseconds by default — so these placeholders
        // deliberately did not move to seconds with the typed Duration
        // fields, and a one-sided timeUnit change turns this red too.
        // hasSize(1) is load-bearing: getDeclaredMethods() order is
        // unspecified, so a second scan-delay sweep on one coordinator
        // must fail here, not slip past a sampled first match.
        // Dispatch のコメントは 4 箇所が同じ ${...scan-delay:1s} プレースホルダーを読むと説明している。
        // どこか 1 箇所だけ代替値が変更された場合、この検査で食い違いを防ぐ。単位もこの契約の一部で、
        // @Scheduled は単位なしの数値を timeUnit()（既定はミリ秒）で読む。そのため、
        // これらのプレースホルダーは型付き Duration と一緒には秒に変更しておらず、一方だけの timeUnit
        // の変更も失敗する。hasSize(1) の確認は必須である。getDeclaredMethods() の順序は未指定なので、
        // 同じコーディネーターに scan-delay の走査が 2 つあれば、最初の一致だけで通さず必ず失敗する必要
        // がある。
        String expected = "${qwen.managed-agent.dispatch.scan-delay:1s}";
        // application.yml supplies the key in a packaged server, making
        // the annotation fallback inert there — pin the shipped value
        // the Dispatch comment names as the deployed default.
        // 配布版サーバーでは application.yml がキーを設定するため、注釈の代替値は使われない。Dispatch
        // のコメントが実デプロイの既定値として示す配布設定の値を確認する。
        assertThat(applicationYmlValues()).containsEntry(
                "qwen.managed-agent.dispatch.scan-delay", "1s");
        for (Class<?> coordinator : List.of(ActionResponseCoordinator.class,
                HarnessCoordinator.class, SessionLifecycleCoordinator.class,
                HostedCleanupRetryCoordinator.class)) {
            assertThat(schedulesOn(coordinator, "dispatch.scan-delay"))
                    .as(coordinator.getSimpleName())
                    .hasSize(1)
                    .allSatisfy(scheduled -> {
                        assertThat(scheduled.fixedDelayString())
                                .isEqualTo(expected);
                        assertThat(scheduled.timeUnit())
                                .isEqualTo(TimeUnit.MILLISECONDS);
                    });
        }
    }

    @Test
    public void theReadmeNamesEveryPlaceholderOnlyCadence() throws Exception {
        // The README's unit rule names the cadences that live only in
        // @Scheduled placeholders. A hand-maintained list goes stale the
        // next time the base adds one — it already falsified the sentence
        // once — so pin the sentence against a sweep of every
        // ${qwen.managed-agent.*} schedule placeholder in the module: the
        // sentence covers exactly the swept keys that have no typed
        // Duration field — the startup warning cannot see those —
        // while a typed cadence such as automation.scan-delay stays
        // out. The exact swept set is pinned too: a new placeholder
        // cadence fails here until the README and this set are updated
        // in the same change.
        // README の単位規則は、@Scheduled のプレースホルダーにだけ存在する周期を列挙する。
        // 手作業の一覧は新しい周期の追加時に古くなり、実際に一度説明との不一致が生じた。
        // そこで、モジュール中のすべての ${qwen.managed-agent.*} のスケジュール用プレースホルダーを走査
        // し、説明文と照合する。対象は型付き Duration フィールドがなく起動時警告では検出できないキーだけ
        // で、automation.scan-delay のような型付き周期は除く。走査結果の集合全体も固定し、
        // プレースホルダー追加時に README と集合を同時に更新するまでテストを失敗させる。
        var swept = new java.util.TreeSet<String>();
        var placeholder = java.util.regex.Pattern.compile(
                "\\$\\{(qwen\\.managed-agent\\.[^}:]+)");
        for (Class<?> owner : moduleClasses()) {
            for (java.lang.reflect.Method method
                    : owner.getDeclaredMethods()) {
                for (Scheduled scheduled
                        : method.getAnnotationsByType(Scheduled.class)) {
                    for (String attribute : new String[] {
                            scheduled.fixedDelayString(),
                            scheduled.fixedRateString(),
                            scheduled.initialDelayString(),
                            scheduled.cron()}) {
                        var matcher = placeholder.matcher(attribute);
                        while (matcher.find()) {
                            swept.add(matcher.group(1).substring(
                                    "qwen.managed-agent.".length()));
                        }
                    }
                }
            }
        }
        assertThat(swept).containsExactlyInAnyOrder(
                "artifacts.projection-interval",
                "automation.scan-delay",
                "channels.scan-delay",
                "child-relay.scan-delay",
                "child-workspace.scan-delay",
                "dispatch.scan-delay",
                "events.replay-floor-interval",
                "message-relay.scan-delay",
                "runtime-broker.mcp-parking.scan-delay",
                "runtime-broker.retention.scan-delay",
                "session-resources.scan-delay",
                "session-worktree.scan-delay",
                "wake-recovery.scan-delay");
        var placeholderOnly = new java.util.TreeSet<String>();
        for (String key : swept) {
            if (!hasTypedField(key)) {
                placeholderOnly.add(key);
            }
        }
        assertThat(readmeNamedCadences())
                .containsExactlyInAnyOrderElementsOf(placeholderOnly);
    }

    @Test
    public void theReadmeNamesEveryMillisBoundSetting() throws Exception {
        // The unit rule's millisecond exceptions are only true while the
        // sentence names every MILLIS-bound field, so derive the expected
        // set from the properties graph instead of pinning names: dropping
        // `automation.lookback` from the sentence, annotating another field
        // MILLIS without documenting it, or naming a seconds-bound key in
        // the span all turn this red.
        // 単位規則のミリ秒の例外が正しいのは、MILLIS でバインドするすべてのフィールドを説明文が列挙して
        // いる間だけである。名前を直接固定せず、プロパティのグラフから期待集合を導出する。説明文から
        // automation.lookback を落とす、別のフィールドを文書更新なしに MILLIS とする、該当箇所に秒単位の
        // キーを書く、いずれも検出する。
        var millisKeys = new java.util.TreeSet<String>();
        collectMillisKeys(ManagedAgentProperties.class, "", millisKeys);
        assertThat(readmeNamedMillisSettings())
                .containsExactlyInAnyOrderElementsOf(millisKeys);
    }

    // 【補足】以下は README / @Scheduled 照合テスト用のヘルパー群。
    // moduleClasses(): 各モジュールの代表クラス（marker）から、そのクラスを含むクラスパス要素（ビルド出力
    // ディレクトリまたは jar）を特定し、中の .class をすべて列挙して Class オブジェクトにする。
    // Class.forName(..., false, ...) の false は「初期化（static 初期化子の実行）をしない」指定で、副作用を避ける。
    private static List<Class<?>> moduleClasses() throws Exception {
        var classes = new java.util.ArrayList<Class<?>>();
        for (Class<?> marker : List.of(ManagedAgentProperties.class,
                com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.class,
                com.alibaba.qwen.code.managedagent.session.ManagedAgentService.class,
                com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService.class,
                com.alibaba.qwen.code.managedagent.persistence.ManagedAgentStore.class,
                com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules.class)) {
            var root = java.nio.file.Path.of(marker.getProtectionDomain().getCodeSource().getLocation().toURI());
            List<String> names;
            if (java.nio.file.Files.isDirectory(root)) {
                try (var paths = java.nio.file.Files.walk(root)) {
                    names = paths.map(root::relativize)
                            .map(path -> path.toString().replace(java.io.File.separatorChar, '/'))
                            .toList();
                }
            } else {
                try (var jar = new java.util.jar.JarFile(root.toFile())) {
                    names = jar.stream().map(java.util.jar.JarEntry::getName).toList();
                }
            }
            var classNames = names.stream().filter(name -> name.endsWith(".class"))
                    .filter(name -> !name.equals("module-info.class")).toList();
            assertThat(classNames).as("classes containing %s", marker).isNotEmpty();
            for (String name : classNames) {
                classes.add(Class.forName(name.substring(0, name.length() - ".class".length())
                        .replace('/', '.'), false, marker.getClassLoader()));
            }
        }
        return classes;
    }

    private static boolean hasTypedField(String key) {
        // Walk the properties graph segment by segment: a placeholder key
        // with a matching field at every hop is a typed setting, however
        // its cadence is driven.
        // プロパティのグラフをパスの区切りごとにたどる。各段階に対応フィールドがあるプレースホルダーキー
        // は、周期の駆動方法にかかわらず型付き設定である。
        Class<?> current = ManagedAgentProperties.class;
        for (String segment : key.split("\\.")) {
            var camel = new StringBuilder(segment);
            int dash;
            while ((dash = camel.indexOf("-")) >= 0) {
                camel.replace(dash, dash + 2, Character.toString(
                        Character.toUpperCase(camel.charAt(dash + 1))));
            }
            java.lang.reflect.Field field = null;
            for (java.lang.reflect.Field candidate
                    : current.getDeclaredFields()) {
                if (candidate.getName().contentEquals(camel)) {
                    field = candidate;
                    break;
                }
            }
            if (field == null) {
                return false;
            }
            current = field.getType();
        }
        return true;
    }

    private static void collectMillisKeys(Class<?> type, String prefix,
            java.util.Set<String> millisKeys) {
        // Field-path walk, not getDeclaredClasses: the README names property
        // keys, so the path of fields is the key's source — a depth-2 group
        // such as RuntimeBroker.WorkspaceMount binds under its field's name.
        // everyDurationFieldDeclaresABindingUnit already pins the full
        // inventory and each field's declared unit; this collects the
        // MILLIS-declared keys only.
        // getDeclaredClasses でなくフィールドのパスをたどる。README が示すのはプロパティキーで、
        // キーの元はフィールドの経路である。深さ 2 の RuntimeBroker.WorkspaceMount のようなグループは
        // そのフィールド名の下にバインドされる。everyDurationFieldDeclaresABindingUnit が全件数と各宣言
        // 単位を確認済みであり、ここでは MILLIS を宣言したキーだけを集める。
        for (java.lang.reflect.Field field : type.getDeclaredFields()) {
            if (java.lang.reflect.Modifier.isStatic(field.getModifiers())) {
                continue;
            }
            if (field.getType() == java.time.Duration.class) {
                var unit = field.getAnnotation(
                        org.springframework.boot.convert.DurationUnit.class);
                if (unit != null
                        && unit.value()
                                == java.time.temporal.ChronoUnit.MILLIS) {
                    millisKeys.add(prefix + kebab(field.getName()));
                }
                continue;
            }
            Class<?> group = null;
            if (isNestedInProperties(field.getType())) {
                group = field.getType();
            } else if (field.getGenericType()
                            instanceof java.lang.reflect.ParameterizedType list
                    && list.getActualTypeArguments()[0]
                            instanceof Class<?> element
                    && isNestedInProperties(element)) {
                group = element;
            }
            if (group != null) {
                collectMillisKeys(group,
                        prefix + kebab(field.getName()) + ".", millisKeys);
            }
        }
    }

    // 【補足】isNestedInProperties(): ManagedAgentProperties の（何段階か内側の）入れ子クラスかを判定する。
    // kebab(): Java のフィールド名（camelCase）を設定キーの kebab-case に変換する（例: scanDelay → scan-delay）。
    private static boolean isNestedInProperties(Class<?> candidate) {
        for (Class<?> enclosing = candidate.getEnclosingClass();
                enclosing != null;
                enclosing = enclosing.getEnclosingClass()) {
            if (enclosing == ManagedAgentProperties.class) {
                return true;
            }
        }
        return false;
    }

    private static String kebab(String camel) {
        var out = new StringBuilder();
        for (int i = 0; i < camel.length(); i++) {
            char c = camel.charAt(i);
            if (Character.isUpperCase(c)) {
                out.append('-').append(Character.toLowerCase(c));
            } else {
                out.append(c);
            }
        }
        return out.toString();
    }

    private static String readmeText() throws java.io.IOException {
        // Surefire runs from the module directory; an IDE run from the
        // repository root needs the module path spelled out.
        // Surefire はモジュールのディレクトリから実行する。IDE でリポジトリルートから実行するときには、
        // モジュールのパスの明示が必要になる。
        var path = java.nio.file.Path.of("..", "README.md");
        if (!java.nio.file.Files.exists(path)) {
            path = java.nio.file.Path.of("packages", "managed-agent-server", "README.md");
        }
        // Whitespace-normalized: the sentence wraps mid-list, so a raw
        // indexOf would miss a phrase split across lines.
        // 説明文は一覧の途中で改行しているため、空白を正規化する。そのまま indexOf を使うと行をまたぐ句
        // を検出できない。
        return java.nio.file.Files.readString(path)
                .replaceAll("\\s+", " ");
    }

    // 【補足】README の特定の文（開始フレーズ〜終了フレーズの範囲）から、バッククォートで囲まれた設定キーを抜き出す。
    // readmeNamedCadences() は「プレースホルダーだけで指定する周期」の一覧、readmeNamedMillisSettings() は
    // 「ミリ秒で解釈される設定」の一覧を取り出す。開始・終了が見つからなければ assertThat で失敗させる。
    private static java.util.Set<String> readmeNamedCadences()
            throws java.io.IOException {
        var text = readmeText();
        int start = text.indexOf("Cadences bound through");
        int end = text.indexOf("also read", start);
        assertThat(start).isGreaterThanOrEqualTo(0);
        assertThat(end).isGreaterThan(start);
        return readmeBacktickedKeys(text, start, end);
    }

    private static java.util.Set<String> readmeNamedMillisSettings()
            throws java.io.IOException {
        var text = readmeText();
        int start = text.indexOf("Millisecond-bound settings");
        int end = text.indexOf(
                "bind a suffix-less number as milliseconds", start);
        assertThat(start).isGreaterThanOrEqualTo(0);
        assertThat(end).isGreaterThan(start);
        return readmeBacktickedKeys(text, start, end);
    }

    private static java.util.Set<String> readmeBacktickedKeys(String text,
            int start, int end) {
        var named = new java.util.TreeSet<String>();
        var backtick = java.util.regex.Pattern.compile("`([^`]+)`")
                .matcher(text.substring(start, end));
        while (backtick.find()) {
            // "@Scheduled" carries no dot; the setting keys all do.
            // @Scheduled にドットはなく、設定キーにはすべてドットがある。
            if (backtick.group(1).contains(".")) {
                named.add(backtick.group(1));
            }
        }
        return named;
    }

    private static List<Scheduled> schedulesOn(Class<?> owner,
            String placeholderFragment) {
        // getDeclaredMethods, not getMethods: Spring schedules
        // package-private methods too. getAnnotationsByType, not
        // getAnnotation: javac emits only the @Schedules container for a
        // repeated annotation, so getAnnotation would drop a doubled sweep
        // entirely. Matching every schedule attribute keeps a
        // fixedRateString or cron twin on the same placeholder visible to
        // hasSize(1) too.
        // Spring はパッケージ限定のメソッドもスケジュールするので getDeclaredMethods を使う。また javac
        // は繰り返し注釈を @Schedules コンテナだけで表すため、getAnnotation では二重の走査を見落とす。
        // そこで getAnnotationsByType を使う。スケジュールの全属性と照合し、同じプレースホルダーを使う
        // fixedRateString や cron の重複も hasSize(1) で検出する。
        return java.util.Arrays.stream(owner.getDeclaredMethods())
                .map(method -> method.getAnnotationsByType(Scheduled.class))
                .flatMap(java.util.Arrays::stream)
                .filter(scheduled -> scheduled.fixedDelayString()
                        .contains(placeholderFragment)
                        || scheduled.fixedRateString()
                                .contains(placeholderFragment)
                        || scheduled.cron().contains(placeholderFragment))
                .toList();
    }

    // 【補足】一度削除した設定項目（利用者のいない設定）が再び追加されていないことをリフレクションで確認する回帰テスト。
    @Test
    public void droppedConfigSurfacesStayDropped() {
        // The kubernetes* and cliEntry blocks had no consumer; they come
        // back only together with their provisioner/invocation. The
        // Dispatch and Channels scanDelay fields are the other dropped
        // surfaces: each cadence lives only in application.yml and its
        // @Scheduled placeholders, which read a bare number as
        // milliseconds — a typed field would only certify a unit the
        // placeholder never reads.
        // kubernetes* と cliEntry の各設定には利用元がなかったため、対応するプロビジョナーや起動処理と
        // 一緒にだけ戻す。削除したほかの設定は Dispatch と Channels の scanDelay フィールドである。
        // 実際の周期は application.yml と、単位なし数値をミリ秒で読む @Scheduled のプレースホルダーだけ
        // にあり、型付きフィールドを置いてもプレースホルダーが読まない単位を検証するだけになる。
        assertThat(ManagedAgentProperties.Dispatch.class
                .getDeclaredFields()).noneMatch(field -> field.getName()
                        .equals("scanDelay"));
        assertThat(ManagedAgentProperties.Channels.class
                .getDeclaredFields()).noneMatch(field -> field.getName()
                        .equals("scanDelay"));
        assertThat(ManagedAgentProperties.RuntimeBroker.class
                .getDeclaredFields()).noneMatch(field -> field.getName()
                        .startsWith("kubernetes"))
                .noneMatch(field -> field.getName().equals("cliEntry"));
    }

    // 【補足】SSH ランタイム（リモートマシンで Harness を動かす構成）のノード一覧のバインドと検証:
    // 1. ノード設定がリスト形式（nodes[0].xxx）で読み込まれ、access に列挙した tenant/actor だけを許可（admits）する
    // 2. ssh.enabled=false（新規受付の停止）にしてもノード設定は保持され、起動できる
    // 3. 子ワークスペースに対応した OS・ファイル名エンコーディングなら、ローカルのワークスペースマウントとの併用も可。
    //    ただし durable-local-process=false との組み合わせは起動失敗
    // 4. SSH 構成で child-workspaces を有効、またはワークスペースファイルを無効にすると起動失敗
    @Test
    public void
            sshCatalogBindsAndRetainsExistingRuntimeConfigurationWhenNewAdmissionIsDisabled() {
        var remote = new ApplicationContextRunner().withUserConfiguration(PropertiesConfiguration.class)
                .withPropertyValues("qwen.managed-agent.harness.enabled=true",
                        "qwen.managed-agent.harness.workspace-files-enabled=true",
                        "qwen.managed-agent.session-store.enabled=true",
                        "qwen.managed-agent.runtime-broker.enabled=true",
                        "qwen.managed-agent.runtime-broker.ssh.enabled=true",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].node-id=mac",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].display-name=Build Mac",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].ssh-host=build-mac",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].node-executable=/node",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].qwen-entry=/cli.js",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].state-directory=/state",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].allowed-roots[0]=/work",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].publication-port=41270",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].qwen-version=0.25.1",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].access[0].tenant-id=tenant",
                        "qwen.managed-agent.runtime-broker.ssh.nodes[0].access[0].actor-id=actor");
        remote.run(started -> {
            assertThat(started).hasNotFailed();
            var ssh = started.getBean(ManagedAgentProperties.class).getRuntimeBroker().getSsh();
            assertThat(ssh.isEnabled()).isTrue();
            assertThat(ssh.getNodes().getFirst().admits("tenant", "actor")).isTrue();
            assertThat(ssh.getNodes().getFirst().admits("tenant", "other")).isFalse();
        });
        remote.withPropertyValues("qwen.managed-agent.runtime-broker.ssh.enabled=false")
                .run(started -> assertThat(started).hasNotFailed());
        if (ManagedAgentProperties.childWorkspacesSupportedOn(System.getProperty("os.name"))
                && ManagedAgentProperties.utf8FileNames(System.getProperty("sun.jnu.encoding"))) {
            var mixed = remote.withPropertyValues("qwen.managed-agent.runtime-broker.child-workspaces-enabled=true",
                    "qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=tenant",
                    "qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=local-storage",
                    "qwen.managed-agent.runtime-broker.workspace-mounts[0].root=/workspace");
            mixed.run(started -> {
                assertThat(started).hasNotFailed();
                var broker = started.getBean(ManagedAgentProperties.class).getRuntimeBroker();
                assertThat(broker.getSsh().isEnabled()).isTrue();
                assertThat(broker.isChildWorkspacesEnabled()).isTrue();
            });
            mixed.withPropertyValues(DURABLE_KEY + "=false").run(started -> assertThat(started).hasFailed());
        }
        for (String invalid : List.of("runtime-broker.child-workspaces-enabled=true", "harness.workspace-files-enabled=false")) {
            remote.withPropertyValues("qwen.managed-agent." + invalid).run(started -> assertThat(started).hasFailed());
        }
    }

    // 【補足】validateWorkspaceFiles() は手で呼ぶだけでなく、Spring がプロパティ Bean を初期化したときにも自動で
    // 走ることの確認（不正な組み合わせならコンテキスト起動自体が失敗する）。
    // isolation-class=workspace（ワークスペース単位でプロセスを共有）ではワークスペースファイル機能を使えない、
    // Harness を有効にするならセッションストアも必須、という 2 つのルールを見る。
    @Test
    public void validatesWorkspaceFilesWhenSpringInitializesTheProperties() {
        ApplicationContextRunner context = new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class);
        context.run(started -> assertThat(started).hasNotFailed());
        ApplicationContextRunner enabled = context.withPropertyValues(
                "qwen.managed-agent.harness.enabled=true",
                "qwen.managed-agent.harness.workspace-files-enabled=true",
                "qwen.managed-agent.session-store.enabled=true",
                "qwen.managed-agent.runtime-broker.enabled=true",
                "qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=tenant",
                "qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage",
                "qwen.managed-agent.runtime-broker.workspace-mounts[0].root=/workspace");
        enabled.run(started -> assertThat(started).hasNotFailed());
        enabled.withPropertyValues("qwen.managed-agent.runtime-broker.isolation-class=workspace")
                .run(started -> assertThat(started).hasFailed()
                        .getFailure().hasRootCauseInstanceOf(IllegalStateException.class)
                        .hasRootCauseMessage("Hosted Workspace files require"
                                + " a supported Harness, Session Store and Session-isolated"
                                + " local-process Broker with Workspace mounts or an SSH-only Broker"));
        // A definition Session publishes instructions through the Session
        // Store at Harness create, so the Harness implies the Store even
        // when Workspace files are off.
        // 定義を使うセッションは Harness での作成時に Session Store を通して instructions を公開する
        // ため、Workspace ファイルが無効でも、Harness を有効にするなら Store が必要である。
        context.withPropertyValues(
                "qwen.managed-agent.harness.enabled=true",
                "qwen.managed-agent.session-store.enabled=false")
                .run(started -> assertThat(started).hasFailed()
                        .getFailure().hasRootCauseInstanceOf(IllegalStateException.class)
                        .hasRootCauseMessage("Hosted Harness requires the Managed Session Store"));
    }

    // 【補足】公開子エージェント（public child agents: セッションから子エージェントを起動する機能）の受付条件
    // admitsPublicChildAgents() の確認。設定 workspace-child-agents-enabled は既定で true だが、実際に受け付けるのは
    // 次をすべて満たすときだけ（どれか 1 つ欠けると false）:
    // ワークスペースシェルが有効 / 子エージェント設定が有効 / durable-local-process / セッション単位の分離 /
    // provisioner が local-process 系（static は不可）。既定値だけでは対応していない実行形態を有効化しない。
    @Test
    public void publicChildrenDefaultOnWithoutEnablingUnsupportedRuntimeProfiles() {
        var properties = new ManagedAgentProperties();
        assertThat(properties.getHarness().isWorkspaceChildAgentsEnabled()).isTrue();
        assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getHarness().setWorkspaceShellEnabled(true);
        assertThat(properties.admitsPublicChildAgents()).isTrue();
        properties.getHarness().setWorkspaceChildAgentsEnabled(false);
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getHarness().setWorkspaceChildAgentsEnabled(true);
        properties.getRuntimeBroker().setDurableLocalProcess(false);
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getRuntimeBroker().setDurableLocalProcess(true);
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getRuntimeBroker().setBoundSessionIsolationClass("session");
        properties.getRuntimeBroker().setProvisioner("static");
        assertThat(properties.admitsPublicChildAgents()).isFalse();
    }

    // 【補足】SSH 実行（provisioner=ssh-process）の場合の公開子エージェント受付条件: ノードが 1 つ以上設定され、
    // isolation-class と bound-session-isolation-class の両方が session であること。durable-local-process は関係しない。
    // external-scratch（外部ランタイム）では受け付けない。
    @Test
    public void publicChildrenAdmitAnSshBrokerWithNodesAndSessionIsolation() {
        var properties = new ManagedAgentProperties();
        properties.getHarness().setWorkspaceShellEnabled(true);
        properties.getRuntimeBroker().setProvisioner("ssh-process");
        // D5′: the SSH arm mirrors the sshFiles capability expression — a
        // configured node and session isolation on both classes.
        // D5′。SSH 分岐は sshFiles の機能条件を反映する。両クラスとも設定済みのノードとセッションの分離
        // を必要とする。
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getRuntimeBroker().getSsh().setNodes(List.of(new SshRuntimeSettings.Node(
                "remote", "Remote", "remote-host", "/node", "/cli.js", "/state",
                List.of("/work"), 41270, "0.25.1", List.of())));
        assertThat(properties.admitsPublicChildAgents()).isTrue();
        properties.getRuntimeBroker().setIsolationClass("workspace");
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getRuntimeBroker().setIsolationClass("session");
        properties.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        assertThat(properties.admitsPublicChildAgents()).isFalse();
        properties.getRuntimeBroker().setBoundSessionIsolationClass("session");
        assertThat(properties.admitsPublicChildAgents()).isTrue();
        // durable-local-process belongs to the local arm only.
        // durable-local-process はローカル側の分岐だけに属する。
        properties.getRuntimeBroker().setDurableLocalProcess(false);
        assertThat(properties.admitsPublicChildAgents()).isTrue();
        properties.getRuntimeBroker().setProvisioner("external-scratch");
        assertThat(properties.admitsPublicChildAgents()).isFalse();
    }

    // 【補足】application.yml の workspace-child-agents-enabled は「環境変数、無ければ true」。環境変数を
    // 未設定 / false にした 2 通りで起動し、バインド結果が true / false になることを確認する。
    // どちらの場合もシェル等が無効なので admitsPublicChildAgents() は false のまま。
    @Test
    public void publicChildEnvironmentOverrideDisablesTheShippedDefault() throws Exception {
        String key = "qwen.managed-agent.harness.workspace-child-agents-enabled";
        String variable = "QWEN_MANAGED_AGENT_WORKSPACE_CHILD_AGENTS_ENABLED";
        var values = applicationYmlValues();
        assertThat(values).containsEntry(key, "${" + variable + ":true}");
        for (boolean disabled : List.of(false, true)) {
            new ApplicationContextRunner()
                    .withPropertyValues(key + "=" + values.get(key))
                    .withInitializer(ctx -> {
                        var ambient = new java.util.LinkedHashMap<String, Object>(System.getenv());
                        ambient.remove(variable);
                        if (disabled) {
                            ambient.put(variable, "false");
                        }
                        ctx.getEnvironment().getPropertySources().replace("systemEnvironment",
                                new org.springframework.core.env.MapPropertySource("systemEnvironment", ambient));
                    })
                    .withUserConfiguration(PropertiesConfiguration.class)
                    .run(started -> {
                        assertThat(started).hasNotFailed();
                        var bound = started.getBean(ManagedAgentProperties.class);
                        assertThat(bound.getHarness().isWorkspaceChildAgentsEnabled()).isEqualTo(!disabled);
                        assertThat(bound.admitsPublicChildAgents()).isFalse();
                    });
        }
    }

    // 【補足】ワークスペースシェル（エージェントがシェルコマンドを実行する機能）は既定で無効。有効化するには:
    // - 承認モードが「利用者に確認する」もの（default / auto-edit。大文字小文字は無視）であること。
    //   yolo（確認なしで実行）・plan・空・未知の値は起動失敗
    // - Harness・ワークスペースファイル・セッションストア・ランタイムブローカーがすべて有効で、
    //   セッション単位の分離かつ static 以外の provisioner であること
    @Test
    public void shellAdmissionIsDefaultOffAndRequiresAnAskingModeAndFiles() throws Exception {
        String key = "qwen.managed-agent.harness.workspace-shell-enabled";
        assertThat(applicationYmlValues()).containsEntry(key,
                "${QWEN_MANAGED_AGENT_WORKSPACE_SHELL_ENABLED:false}");
        assertThat(new ManagedAgentProperties().getHarness().isWorkspaceShellEnabled()).isFalse();
        ApplicationContextRunner supported = new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .withPropertyValues(
                        key + "=true",
                        "qwen.managed-agent.harness.enabled=true",
                        "qwen.managed-agent.harness.workspace-files-enabled=true",
                        "qwen.managed-agent.harness.approval-mode=default",
                        "qwen.managed-agent.session-store.enabled=true",
                        "qwen.managed-agent.runtime-broker.enabled=true",
                        "qwen.managed-agent.runtime-broker.workspace-mounts[0].tenant-id=tenant",
                        "qwen.managed-agent.runtime-broker.workspace-mounts[0].storage-id=storage",
                        "qwen.managed-agent.runtime-broker.workspace-mounts[0].root=/workspace");
        for (String mode : List.of("default", "auto-edit", "DEFAULT")) {
            supported.withPropertyValues("qwen.managed-agent.harness.approval-mode=" + mode)
                    .run(started -> assertThat(started).hasNotFailed());
        }
        for (String mode : List.of("yolo", "", " ", "plan", "unknown")) {
            supported.withPropertyValues("qwen.managed-agent.harness.approval-mode=" + mode)
                    .run(started -> assertThat(started).hasFailed());
        }
        for (String invalid : List.of("harness.workspace-files-enabled=false", "harness.enabled=false",
                "session-store.enabled=false", "runtime-broker.enabled=false",
                "runtime-broker.isolation-class=workspace", "runtime-broker.provisioner=static")) {
            supported.withPropertyValues("qwen.managed-agent." + invalid)
                    .run(started -> assertThat(started).hasFailed());
        }
        ManagedAgentProperties missing = new ManagedAgentProperties();
        missing.getHarness().setWorkspaceShellEnabled(true);
        missing.getHarness().setWorkspaceFilesEnabled(true);
        missing.getHarness().setApprovalMode(null);
        assertThatThrownBy(missing::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class);
    }

    // 【補足】bound-session-isolation-class（セッションに割り当てるランタイムの分離単位）の検証:
    // 既定は session。workspace は durable な local-process ブローカーで、子ワークスペースが無効な場合だけ許可
    // （ただし external-workspace プロバイダーなら durable でなくても可）。session / workspace 以外の値は拒否。
    @Test
    public void
            boundSessionIsolationDefaultsToSessionAndWorkspaceRequiresADurableLocalBrokerWithoutChildren() {
        ManagedAgentProperties plain = new ManagedAgentProperties();
        assertThat(plain.getRuntimeBroker().getBoundSessionIsolationClass()).isEqualTo("session");
        plain.validateWorkspaceFiles();

        ManagedAgentProperties workspace = new ManagedAgentProperties();
        workspace.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        workspace.validateWorkspaceFiles();

        ManagedAgentProperties unknown = new ManagedAgentProperties();
        unknown.getRuntimeBroker().setBoundSessionIsolationClass("tenant");
        assertThatThrownBy(unknown::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("session or workspace");

        ManagedAgentProperties notDurable = new ManagedAgentProperties();
        notDurable.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        notDurable.getRuntimeBroker().setDurableLocalProcess(false);
        assertThatThrownBy(notDurable::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("durable");

        ManagedAgentProperties withChildren = new ManagedAgentProperties();
        withChildren.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        withChildren.getRuntimeBroker().setChildWorkspacesEnabled(true);
        assertThatThrownBy(withChildren::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("child Workspaces");

        ManagedAgentProperties nonLocal = new ManagedAgentProperties();
        nonLocal.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        nonLocal.getRuntimeBroker().setProvisioner("static");
        assertThatThrownBy(nonLocal::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("local-process");

        ManagedAgentProperties externalWorkspace = new ManagedAgentProperties();
        externalWorkspace.getRuntimeBroker().setProvisioner("external-workspace");
        externalWorkspace.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        externalWorkspace.getRuntimeBroker().setDurableLocalProcess(false);
        externalWorkspace.getRuntimeBroker().setTrustedLocalRebootRecovery(false);
        externalWorkspace.getRuntimeBroker().setExternalProviderUrl("https://provider.example");
        externalWorkspace.getRuntimeBroker().setExternalProviderToken("test-provider-token");
        externalWorkspace.getRuntimeBroker().setWorkspaceId("workspace");
        externalWorkspace.getRuntimeBroker().setWorkspaceCwd("/workspace");
        assertThatCode(externalWorkspace::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    // 【補足】session-create-warm（セッション作成時にランタイムを事前起動しておく設定）は既定で無効。
    // 有効にできるのは workspace 分離のときだけで、session 分離や SSH ノードとの併用は拒否する。
    @Test
    public void sessionCreateWarmDefaultsOffAndRequiresWorkspaceIsolationWithoutSshNodes() {
        ManagedAgentProperties plain = new ManagedAgentProperties();
        assertThat(plain.getRuntimeBroker().isSessionCreateWarm()).isFalse();

        ManagedAgentProperties workspace = new ManagedAgentProperties();
        workspace.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        workspace.getRuntimeBroker().setSessionCreateWarm(true);
        workspace.validateWorkspaceFiles();

        ManagedAgentProperties session = new ManagedAgentProperties();
        session.getRuntimeBroker().setSessionCreateWarm(true);
        assertThatThrownBy(session::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Session-create warm");

        ManagedAgentProperties ssh = new ManagedAgentProperties();
        ssh.getRuntimeBroker().setBoundSessionIsolationClass("workspace");
        ssh.getRuntimeBroker().setSessionCreateWarm(true);
        ssh.getRuntimeBroker().getSsh().setNodes(List.of(new SshRuntimeSettings.Node("mac", "Mac", "test-host",
                "/node", "/cli.js", "/state", List.of("/work"), 41270, "0.25.1", List.of())));
        assertThatThrownBy(ssh::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Session-create warm");
    }

    // 【補足】ApplicationContextRunner に載せる最小構成。@EnableConfigurationProperties で ManagedAgentProperties を
    // Bean として登録し、qwen.managed-agent.* の設定値をバインドさせるだけのクラス。
    @Configuration(proxyBeanMethods = false)
    @EnableConfigurationProperties(
            ManagedAgentProperties.class)
    public static class PropertiesConfiguration {}

    // 【補足】読み取り権限の再確認間隔（read-grant-recheck-interval / read-revalidation-interval）の Java 側既定値（5 秒）と、
    // 同梱 application.yml の値が一致することを確認する。QWEN_MANAGED_AGENT_* の環境変数を取り除いた環境で
    // yml を実際にバインドし、実行マシンの環境に左右されないようにしている。
    @Test
    public void relaxationDefaultsMatchTheShippedConfiguration() throws Exception {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        assertThat(properties.getEvents().getReadGrantRecheckInterval())
                .isEqualTo(java.time.Duration.ofSeconds(5));
        assertThat(properties.getArtifacts().getReadRevalidationInterval())
                .isEqualTo(java.time.Duration.ofSeconds(5));
        // ... and the shipped application.yml mirrors the same values.
        // 配布される application.yml にも同じ値が設定されている。
        var yaml = new org.springframework.boot.env.YamlPropertySourceLoader()
                .load("application.yml",
                        new org.springframework.core.io.ClassPathResource(
                                "application.yml"));
        // The flattened keys must exist: a renamed or dropped key would
        // bind nothing, and the value assertions below would pass on the
        // Java defaults.
        // フラット化された設定キーが存在することを確認する。キーが改名・削除されると何もバインドされず、
        // 以下の値の検査だけでは Java の既定値で通ってしまう。
        assertThat(yaml).anySatisfy(source -> {
            assertThat(source.containsProperty("qwen.managed-agent.events"
                    + ".read-grant-recheck-interval")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.artifacts"
                    + ".read-revalidation-interval")).isTrue();
        });
        new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .withInitializer(ctx -> {
                    // The yaml's ${QWEN_*} placeholders must resolve to
                    // their shipped defaults regardless of the ambient shell.
                    // YAML の ${QWEN_*} プレースホルダーは、周囲のシェル環境にかかわらず配布時の既定値に解決さ
                    // れる必要がある。
                    java.util.Map<String, Object> ambient =
                            new java.util.LinkedHashMap<>(System.getenv());
                    ambient.keySet().removeIf(name -> name
                            .startsWith("QWEN_MANAGED_AGENT_"));
                    ctx.getEnvironment().getPropertySources().replace(
                            "systemEnvironment",
                            new org.springframework.core.env.MapPropertySource(
                                    "systemEnvironment", ambient));
                    yaml.forEach(ctx.getEnvironment().getPropertySources()
                            ::addLast);
                })
                .run(started -> {
                    assertThat(started).hasNotFailed();
                    ManagedAgentProperties bound = started
                            .getBean(ManagedAgentProperties.class);
                    assertThat(bound.getEvents().getReadGrantRecheckInterval())
                            .isEqualTo(java.time.Duration.ofSeconds(5));
                    assertThat(bound.getArtifacts()
                            .getReadRevalidationInterval())
                            .isEqualTo(java.time.Duration.ofSeconds(5));
                });
    }

    // 【補足】ワークスペースファイル機能を有効にできる「完全な構成」から、項目を 1 つずつ壊して必ず拒否されることを確認する。
    // invalid は「プロパティを 1 か所だけ変更する関数」のリスト（Consumer<T> は値を受け取って何も返さない関数型
    // インターフェース。p -> ... はラムダ式）。各ループで正常構成を作って通ることを確かめてから、1 か所壊して検証する。
    @Test
    public void fileAdmissionRequiresTheCompleteTrustedLocalDeployment() {
        assertThatCode(() -> new ManagedAgentProperties().validateWorkspaceFiles()).doesNotThrowAnyException();
        List<Consumer<ManagedAgentProperties>> invalid = List.of(
                p -> p.getHarness().setEnabled(false),
                p -> p.getSessionStore().setEnabled(false),
                p -> p.getRuntimeBroker().setEnabled(false),
                p -> p.getRuntimeBroker().setProvisioner("static"),
                p -> p.getRuntimeBroker().setIsolationClass("workspace"),
                p -> p.getRuntimeBroker().setWorkspaceMounts(List.of()),
                p -> p.getHarness().setApprovalMode("plan"),
                p -> p.getHarness().setApprovalMode("auto"),
                p -> p.getHarness().setApprovalTimeout(java.time.Duration.ofMillis(999)));
        for (Consumer<ManagedAgentProperties> change : invalid) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getHarness().setEnabled(true);
            properties.getHarness().setWorkspaceFilesEnabled(true);
            properties.getSessionStore().setEnabled(true);
            properties.getRuntimeBroker().setEnabled(true);
            properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                    new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "storage", "/workspace")));
            assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
            properties.getHarness().setApprovalMode("default");
            assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
            properties.getHarness().setApprovalMode("auto-edit");
            assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
            change.accept(properties);
            assertThatThrownBy(properties::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class);
        }
    }

    // 【補足】自動化（automation: 定期実行・/loop など）の調整値が同梱 application.yml から既定値どおりにバインドされること、
    // 環境変数（QWEN_MANAGED_AGENT_AUTOMATION_ENABLED）と設定キーのどちらでも無効化できることを確認する。
    @Test
    public void automationTunablesBindFromTheShippedConfiguration() throws Exception {
        assertThat(new ManagedAgentProperties().getAutomation().isEnabled())
                .isTrue();
        var yaml = new org.springframework.boot.env.YamlPropertySourceLoader()
                .load("application.yml",
                        new org.springframework.core.io.ClassPathResource(
                                "application.yml"));
        // The flattened keys must exist: a renamed or dropped key binds
        // nothing, and the Java defaults below would silently win.
        // フラット化されたキーが存在しなければならない。改名・削除されたキーは何もバインドせず、下の
        // Java の既定値が黙って使われてしまう。
        assertThat(yaml).anySatisfy(source -> {
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".enabled")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".scan-delay")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".lease")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".late-tolerance")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".lookback")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".max-slots-per-tick")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".concurrency")).isTrue();
            assertThat(source.containsProperty("qwen.managed-agent.automation"
                    + ".scanner-threads")).isTrue();
        });
        var runner = new ApplicationContextRunner()
                .withUserConfiguration(PropertiesConfiguration.class)
                .withInitializer(ctx -> {
                    java.util.Map<String, Object> ambient =
                            new java.util.LinkedHashMap<>(System.getenv());
                    ambient.keySet().removeIf(name -> name
                            .startsWith("QWEN_MANAGED_AGENT_"));
                    ctx.getEnvironment().getPropertySources().replace(
                            "systemEnvironment",
                            new org.springframework.core.env.MapPropertySource(
                                    "systemEnvironment", ambient));
                    yaml.forEach(ctx.getEnvironment().getPropertySources()
                            ::addLast);
                });
        runner.run(started -> {
            assertThat(started).hasNotFailed();
            var automation = started.getBean(ManagedAgentProperties.class)
                    .getAutomation();
            assertThat(automation.isEnabled()).isTrue();
            assertThat(automation.getScanDelay())
                    .isEqualTo(java.time.Duration.ofSeconds(10));
            assertThat(automation.getLease())
                    .isEqualTo(java.time.Duration.ofSeconds(60));
            assertThat(automation.getLateTolerance())
                    .isEqualTo(java.time.Duration.ofMinutes(5));
            assertThat(automation.getLookback())
                    .isEqualTo(java.time.Duration.ofHours(24));
            assertThat(automation.getMaxSlotsPerTick()).isEqualTo(1000);
            assertThat(automation.getConcurrency()).isEqualTo(4);
            assertThat(automation.getScannerThreads()).isEqualTo(4);
        });
        for (String override : List.of(
                "QWEN_MANAGED_AGENT_AUTOMATION_ENABLED=false",
                "qwen.managed-agent.automation.enabled=false")) {
            runner.withPropertyValues(override).run(started -> {
                assertThat(started).hasNotFailed();
                assertThat(started.getBean(ManagedAgentProperties.class)
                        .getAutomation().isEnabled()).isFalse();
            });
        }
    }

    // 【補足】自動化が有効な間は、件数・並列数・スレッド数・各時間が 0 以下なら起動時に拒否する
    // （0 だとスキャンが回らない・無限ループになるなど、黙って機能が壊れるため）。
    @Test
    public void automationTunablesRefuseNonPositiveValuesAtStartup() {
        List<Consumer<ManagedAgentProperties>> invalid = List.of(
                p -> p.getAutomation().setMaxSlotsPerTick(0),
                p -> p.getAutomation().setConcurrency(0),
                p -> p.getAutomation().setScannerThreads(0),
                p -> p.getAutomation().setScanDelay(
                        java.time.Duration.ZERO),
                p -> p.getAutomation().setLease(java.time.Duration.ZERO),
                p -> p.getAutomation().setLateTolerance(
                        java.time.Duration.ZERO),
                p -> p.getAutomation().setLookback(java.time.Duration.ZERO));
        for (Consumer<ManagedAgentProperties> change : invalid) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            // The complete values bind cleanly: the offender alone throws.
            // すべてを指定した正常な値はバインドでき、例外が出るのは問題の項目だけである。
            assertThatCode(properties::validateWorkspaceFiles)
                    .doesNotThrowAnyException();
            change.accept(properties);
            assertThatThrownBy(properties::validateWorkspaceFiles)
                    .isInstanceOf(IllegalStateException.class);
        }
        // And automation OFF may carry any values untouched.
        // 自動化が無効なら、どの値を指定してもそのまま保持できる。
        ManagedAgentProperties off = new ManagedAgentProperties();
        off.getAutomation().setEnabled(false);
        off.getAutomation().setMaxSlotsPerTick(0);
        assertThatCode(off::validateWorkspaceFiles).doesNotThrowAnyException();
    }

    // #13753 I3: snapshots are read-only child Workspaces, so their own
    // switch needs the capability's.
    // #13753 I3。スナップショットは読み取り専用の子ワークスペースであるため、そのスイッチは子
    // ワークスペース機能自体が有効であることを必要とする。
    @Test
    public void childSnapshotsAreOffByDefaultAndNeedChildWorkspaces() {
        assertThat(new ManagedAgentProperties().getRuntimeBroker().isChildSnapshotsEnabled()).isFalse();
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setChildSnapshotsEnabled(true);
        assertThatThrownBy(properties::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("Child snapshots require child Workspaces");
        // Beside a valid child-Workspaces configuration, the switch boots.
        // 有効な子ワークスペース構成と組み合わせた場合は、このスイッチを設定しても起動できる。
        properties.getRuntimeBroker().setEnabled(true);
        properties.getRuntimeBroker().setChildWorkspacesEnabled(true);
        properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "storage", "/workspace")));
        if (ManagedAgentProperties.childWorkspacesSupportedOn(System.getProperty("os.name"))
                && ManagedAgentProperties.utf8FileNames(System.getProperty("sun.jnu.encoding"))) {
            assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
        }
    }

    // 【補足】子ワークスペース（子エージェント用に親ワークスペースを複製した作業領域。git を使って作成・マージする）の検証:
    // 1. 既定は無効、git 操作のタイムアウト既定は 2 分
    // 2. 有効化には、マウントを持つ durable な local-process ブローカー（セッション単位分離）が必要
    //    （対応 OS かつ UTF-8 ファイル名の環境でなければ、構成が揃っていても拒否）
    // 3. git タイムアウトは 1 秒以上・上限以下（30ms・999ms・2 時間は拒否）
    // 4. 対応 OS は Linux / macOS で Windows は不可、ファイル名エンコーディングは UTF-8 のみ
    @Test
    public void childWorkspacesAreOffByDefaultAndNeedTheMountingBroker() {
        assertThat(new ManagedAgentProperties().getRuntimeBroker().isChildWorkspacesEnabled()).isFalse();
        assertThat(new ManagedAgentProperties().getRuntimeBroker().getChildWorkspaceGitTimeout())
                .isEqualTo(java.time.Duration.ofMinutes(2));
        List<Consumer<ManagedAgentProperties>> invalid = List.of(
                p -> p.getRuntimeBroker().setEnabled(false),
                p -> p.getRuntimeBroker().setProvisioner("static"),
                p -> p.getRuntimeBroker().setIsolationClass("workspace"),
                // A merge waits for the child's close, which only a durable Broker runs.
                // マージは子のクローズを待つ。このクローズを実行できるのは永続的な Broker だけである。
                p -> p.getRuntimeBroker().setDurableLocalProcess(false),
                p -> p.getRuntimeBroker().setWorkspaceMounts(List.of()));
        for (Consumer<ManagedAgentProperties> change : invalid) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getRuntimeBroker().setEnabled(true);
            properties.getRuntimeBroker().setChildWorkspacesEnabled(true);
            properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                    new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "storage", "/workspace")));
            if (ManagedAgentProperties.childWorkspacesSupportedOn(System.getProperty("os.name"))
                    && ManagedAgentProperties.utf8FileNames(System.getProperty("sun.jnu.encoding"))) {
                assertThatCode(properties::validateWorkspaceFiles).doesNotThrowAnyException();
            } else {
                assertThatThrownBy(properties::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class);
            }
            change.accept(properties);
            assertThatThrownBy(properties::validateWorkspaceFiles).isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("Child Workspaces require");
        }
        for (java.time.Duration timeout : List.of(java.time.Duration.ofMillis(30),
                java.time.Duration.ofMillis(999), java.time.Duration.ofHours(2))) {
            ManagedAgentProperties properties = new ManagedAgentProperties();
            properties.getRuntimeBroker().setEnabled(true);
            properties.getRuntimeBroker().setChildWorkspacesEnabled(true);
            properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                    new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "storage", "/workspace")));
            properties.getRuntimeBroker().setChildWorkspaceGitTimeout(timeout);
            assertThatThrownBy(properties::validateWorkspaceFiles).as(timeout.toString())
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("child-workspace-git-timeout");
        }
        assertThat(ManagedAgentProperties.childWorkspacesSupportedOn("Linux")).isTrue();
        assertThat(ManagedAgentProperties.childWorkspacesSupportedOn("Mac OS X")).isTrue();
        assertThat(ManagedAgentProperties.childWorkspacesSupportedOn("Windows Server 2022")).isFalse();
        assertThat(ManagedAgentProperties.utf8FileNames("UTF-8")).isTrue();
        assertThat(ManagedAgentProperties.utf8FileNames("ANSI_X3.4-1968")).isFalse();
    }
}
