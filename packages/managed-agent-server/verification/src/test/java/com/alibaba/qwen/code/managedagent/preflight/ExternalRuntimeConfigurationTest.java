package com.alibaba.qwen.code.managedagent.preflight;

// 【補足】このファイルの役割: Runtime Broker の provisioner（ランタイムの払い出し方式）に
// 外部プロバイダー型の「external-scratch」「external-workspace」を選んだときの設定検証をテストする。
// 対象は server 側の ManagedAgentPreflight（--check 用の読み取り専用事前チェック）と
// ManagedAgentProperties.validateForPreflight()（起動時の設定検証）。
// 主に次を確認する:
//   1. 環境変数（QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_* など）が正しくプロパティにバインドされる
//   2. scratch 型ではワークスペース系機能（ファイル、マウント、復旧）を有効にすると起動前に拒否される
//   3. 配布テンプレートのプレースホルダートークンや不正なダイジェストを早期に弾く
//   4. 運用者に見える PASS/WARN/FAIL の文言が変わっていない（文言を固定＝pin している）
// 設定ミスを「最初の Turn で初めて失敗する」状態にせず、起動前に気付けるようにするための回帰テスト。

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalHttpRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalRuntimeProvisioner;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.mock.env.MockEnvironment;

import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ExternalRuntimeConfigurationTest {
    // 【補足】external-scratch 用の環境変数一式が ManagedAgentProperties に正しくバインドされ、
    // 起動時検証・Broker チェックがすべて通ることを確認する。さらに、その設定値で実際に
    // ExternalRuntimeProvisioner を組み立て、作成されるリクエストの provisionerKind が設定値
    // （external-scratch）のまま保たれ、managedContext（ホスト側管理のワークスペース文脈）が false であることを検証する。
    // try-with-resources（Java の AutoCloseable）で provisioner を確実に close している。
    @Test
    void bindsScratchEnvironmentSettingsAndPreservesRequestKind() {
        var properties = scratchProperties();
        var broker = properties.getRuntimeBroker();
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.startupValidationCheck(properties).status());
        assertFalse(ManagedAgentPreflight.brokerChecks(properties).stream()
                .anyMatch(check -> check.status() == ManagedAgentPreflight.Status.FAIL));
        assertEquals(Duration.ofSeconds(7), broker.getExternalRequestTimeout());
        assertEquals(Duration.ofSeconds(90), broker.getExternalStartupTimeout());
        assertEquals("placement-service", broker.getExternalProviderId());
        assertEquals("http://provider.invalid/api", broker.getExternalProviderUrl());
        assertEquals("provider-token-for-tests", broker.getExternalProviderToken());
        try (var provisioner = new ExternalRuntimeProvisioner(new ExternalHttpRuntimeClient(
                URI.create(broker.getExternalProviderUrl()), broker.getExternalProviderToken(),
                broker.getExternalRequestTimeout()), broker.getExternalProviderId(),
                broker.getExternalStartupTimeout())) {
            var request = provisioner.createRequest(new RuntimeScope("tenant", broker.getWorkspaceId(),
                    broker.getWorkspaceGeneration(), broker.getWorkspaceCwd(),
                    "sha256:" + "a".repeat(64), broker.getIsolationClass()), "session");
            assertEquals("external-scratch", broker.getProvisioner());
            assertEquals(broker.getProvisioner(), request.getProvisionerKind());
            assertFalse(request.isManagedContext());
        }
    }

    // 【補足】scratch 型は使い捨てセッション専用なので、ワークスペースファイル・ワークスペースマウント・
    // 検証付きワークスペース復旧のいずれかを有効にすると validateForPreflight() が
    // IllegalStateException（"scratch Sessions only"）で拒否することを、設定変更パターンごとに確認する。
    // Consumer<ManagedAgentProperties> のリストで「1 つずつ違う設定ミス」を表現し、ループで同じ検証を回している。
    @Test
    void rejectsManagedWorkspaceFeaturesDuringStartupValidation() {
        List<Consumer<ManagedAgentProperties>> configurations = List.of(
                properties -> properties.getHarness().setWorkspaceFilesEnabled(true),
                properties -> properties.getRuntimeBroker().setWorkspaceMounts(List.of(
                        new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "storage", "/data"))),
                properties -> properties.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true));
        for (var configure : configurations) {
            var properties = scratchProperties();
            configure.accept(properties);
            var error = assertThrows(IllegalStateException.class, properties::validateForPreflight);
            assertTrue(error.getMessage().contains("scratch Sessions only"));
        }
    }

    // 【補足】capability digest は小文字の "sha256:" + 16 進 64 桁が正しい形式。大文字表記を
    // 起動時検証で拒否できることを確認する（実行時まで残すと原因が分かりにくい 409 になるため）。
    @Test
    void rejectsAMalformedHarnessCapabilityDigestDuringStartupValidation() {
        var properties = scratchProperties();
        // Every external scope carries this digest (EmbeddedRuntimeBroker
        // resolves it from the Harness properties); a malformed one only
        // fails later, per warm, as a provider-blaming permanent 409.
        // すべての外部スコープがこのダイジェストを持つ。EmbeddedRuntimeBroker は Harness の設定から解決
        // する。不正な形式でもエラーになるのは後の各事前準備時で、そのたびにプロバイダーが原因に見える
        // 永続的な 409 になる。
        properties.getHarness().setCapabilityDigest("SHA256:" + "A".repeat(64));
        var error = assertThrows(IllegalStateException.class, properties::validateForPreflight);
        assertTrue(error.getMessage().contains("capability digest"), error.getMessage());
    }

    // 【補足】逆に空のダイジェストはこの段階では PASS になること（拒否は Broker 構築時の責務）を確認する。
    @Test
    void acceptsABlankHarnessCapabilityDigestDuringStartupValidation() {
        // The digest is still optional at this gate: the Broker's
        // construction refuses a blank one with its own named message.
        // この検査ではダイジェストは引き続き任意である。空の値は Broker の構築時に専用のメッセージで拒否
        // される。
        var properties = scratchProperties();
        assertEquals("", properties.getHarness().getCapabilityDigest());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.startupValidationCheck(properties).status());
    }

    // 【補足】配布物の設定テンプレートに書かれているプレースホルダー "replace-with-a-long-random-token" を
    // そのまま使うと、起動時検証と ExternalHttpRuntimeClient のコンストラクタの両方で拒否されることを確認する。
    // 公開されている既知の値が本番の認証トークンとして使われる事故を防ぐ。
    @Test
    void rejectsTheShippedTemplateProviderTokenDuringStartupValidation() {
        var properties = scratchProperties();
        // Matches the Harness token precedent: the placeholder satisfies the
        // token format, so it needs its own refusal to not boot as a live
        // bearer credential anyone can read in the distribution.
        // Harness トークンの扱いにそろえる。プレースホルダーもトークンの書式を満たしてしまうため、
        // 配布物から誰でも読める値で実際の Bearer 認証を開始しないよう、個別に拒否する必要がある。
        properties.getRuntimeBroker().setExternalProviderToken("replace-with-a-long-random-token");
        var error = assertThrows(IllegalStateException.class, properties::validateForPreflight);
        assertTrue(error.getMessage().contains("template placeholder"), error.getMessage());
        assertThrows(IllegalArgumentException.class, () -> new ExternalHttpRuntimeClient(
                URI.create("https://provider.invalid/"), "replace-with-a-long-random-token", Duration.ofSeconds(1)));
    }

    // 【補足】パラメータ化テスト（JUnit 5 の @ParameterizedTest + @CsvSource）。外部型 2 種 ×
    // Broker 有効/無効の 4 通りで、事前チェックが「ワーカー側にしか存在しない作業ディレクトリ」や
    // ローカルの状態ディレクトリを要求しないことを確認する。外部型ではワーカーは別ホストにあるため、
    // 事前チェックを実行するホストにそのパスが無くても正常。workspace 行は SKIP、broker-state 行は出ないこと、
    // そして検査によってディレクトリが作られない（読み取り専用である）ことも検証している。
    // @TempDir は JUnit が用意する一時ディレクトリ。
    @org.junit.jupiter.params.ParameterizedTest
    @org.junit.jupiter.params.provider.CsvSource({"external-scratch,true", "external-scratch,false",
        "external-workspace,true", "external-workspace,false"})
    void preflightDoesNotRequireWorkerCwdOrLocalStateDirectory(String kind, boolean enabled, @TempDir Path directory) {
        Path missing = directory.resolve("worker-only");
        assertFalse(Files.exists(missing));
        var checks = ManagedAgentPreflight.checks(new String[] {
                "--qwen.managed-agent.runtime-broker.provisioner=" + kind,
                "--qwen.managed-agent.runtime-broker.workspace-cwd=" + missing,
                "--qwen.managed-agent.runtime-broker.state-directory=",
                "--qwen.managed-agent.harness.enabled=false",
                "--qwen.managed-agent.harness.capability-digest=sha256:" + "a".repeat(64),
                "--qwen.managed-agent.runtime-broker.enabled=" + enabled,
                "--qwen.managed-agent.runtime-broker.workspace-id=scratch",
                "--qwen.managed-agent.runtime-broker.trusted-local-reboot-recovery=false",
                "--qwen.managed-agent.runtime-broker.external-provider-url=http://provider.invalid/api",
                "--qwen.managed-agent.runtime-broker.external-provider-token=provider-token-for-tests",
                "--spring.datasource.url=jdbc:unsupported:preflight",
                "--server.port=0"});
        var validation = checks.stream().filter(check -> check.name().equals("validation"))
                .findFirst().orElseThrow();
        assertEquals(ManagedAgentPreflight.Status.PASS, validation.status());
        var workspace = checks.stream().filter(check -> check.name().equals("workspace"))
                .findFirst().orElseThrow();
        assertEquals(ManagedAgentPreflight.Status.SKIP, workspace.status());
        assertFalse(Files.exists(missing));
        assertFalse(checks.stream().anyMatch(check -> check.name().equals("broker-state")));
    }

    // 【補足】テスト用の設定を組み立てるヘルパー。MockEnvironment（Spring の環境のテスト用実装）に
    // 環境変数相当の値を入れ、本番と同じ loadDefaults() → bind() の手順で ManagedAgentProperties を得る。
    // notes は事前チェックの途中で記録される注意（Check）の受け皿で、空であること＝警告なくバインドできたことを確認する。
    // 鍵には 32 バイトのゼロ配列を Base64 化したダミー値を使っている。
    private static ManagedAgentProperties properties(String provisioner) {
        var environment = new MockEnvironment()
                .withProperty("QWEN_MANAGED_AGENT_RUNTIME_BROKER_ENABLED", "true")
                .withProperty("QWEN_MANAGED_AGENT_RUNTIME_PROVISIONER", provisioner)
                .withProperty("QWEN_MANAGED_AGENT_RUNTIME_BROKER_TOKEN", "broker-token-for-tests")
                .withProperty("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY_ID", "key-1")
                .withProperty("QWEN_MANAGED_AGENT_RUNTIME_CREDENTIAL_KEY",
                        java.util.Base64.getEncoder().encodeToString(new byte[32]))
                .withProperty("QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY", "false")
                .withProperty("QWEN_MANAGED_AGENT_WORKSPACE_ID", "scratch")
                .withProperty("QWEN_MANAGED_AGENT_WORKSPACE_CWD", "/worker/scratch")
                .withProperty("QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_URL", "http://provider.invalid/api")
                .withProperty("QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_TOKEN", "provider-token-for-tests")
                .withProperty("QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_PROVIDER_ID", "placement-service")
                .withProperty("QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_REQUEST_TIMEOUT", "7")
                .withProperty("QWEN_MANAGED_AGENT_EXTERNAL_RUNTIME_STARTUP_TIMEOUT", "90");
        var notes = new ArrayList<ManagedAgentPreflight.Check>();
        ManagedAgentPreflight.loadDefaults(environment, notes);
        var properties = ManagedAgentPreflight.bind(environment, notes);
        assertTrue(notes.isEmpty(), notes.toString());
        return properties;
    }

    // 【補足】brokerChecks() が返す複数のチェック行から name が "broker" の行だけを取り出すヘルパー。
    private static ManagedAgentPreflight.Check brokerCheck(ManagedAgentProperties properties) {
        return ManagedAgentPreflight.brokerChecks(properties).stream()
                .filter(check -> check.name().equals("broker"))
                .findFirst()
                .orElseThrow();
    }

    // 【補足】external-workspace 型そのものはバインド・起動時検証・Broker チェックを通るが、
    // 必要なサービス（Harness・セッションストア）を揃えずにワークスペースファイルだけ有効にすると
    // "Hosted Workspace files require" で拒否されることを確認する。
    @Test
    void bindsTheExternalWorkspaceKindWithoutAdmittingHostedWorkspaceFeatures() {
        var properties = properties(
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE);
        assertEquals(
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE,
                properties.getRuntimeBroker().getProvisioner());
        assertEquals(ManagedAgentPreflight.Status.PASS,
                ManagedAgentPreflight.startupValidationCheck(properties).status());
        var broker = brokerCheck(properties);
        assertEquals(ManagedAgentPreflight.Status.PASS, broker.status(), broker.detail());
        assertTrue(broker.detail().startsWith("external-workspace configuration accepted"),
                broker.detail());
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var error = assertThrows(IllegalStateException.class, properties::validateForPreflight);
        assertTrue(error.getMessage().contains("Hosted Workspace files require"), error.getMessage());
    }

    // 【補足】external-workspace でファイル機能だけを使う正しい構成（Harness・セッションストア・Broker を有効、
    // ワークスペースファイル有効）は受け入れられることを確認したうえで、その構成から 1 項目ずつ崩した場合
    // （必要サービスの無効化、シェルや拡張・子ワークスペースの有効化、ローカルマウントの追加、復旧の有効化）に
    // isExternalWorkspaceFilesConfigured() が false になり、検証で拒否されることを確かめる。
    // 「ローカルマウントにフォールバックして動いてしまう」ことを防ぐのが狙い。
    @Test
    void filesOnlyExternalConfigurationRequiresCompleteServicesWithoutLocalMountFallback() {
        var properties = properties("external-workspace");
        properties.getHarness().setEnabled(true);
        properties.getSessionStore().setEnabled(true);
        properties.getHarness().setWorkspaceFilesEnabled(true);
        assertTrue(properties.isExternalWorkspaceFilesConfigured());
        assertEquals(ManagedAgentPreflight.Status.PASS, ManagedAgentPreflight.toolPathCheck(properties).status());
        properties.validateForPreflight();
        List<Consumer<ManagedAgentProperties>> forbidden = List.of(
                p -> p.getHarness().setEnabled(false), p -> p.getSessionStore().setEnabled(false),
                p -> p.getRuntimeBroker().setEnabled(false), p -> p.getHarness().setWorkspaceShellEnabled(true),
                p -> p.getManagedExtensions().setEnabled(true), p -> p.getRuntimeBroker().setChildWorkspacesEnabled(true),
                p -> p.getRuntimeBroker().setWorkspaceMounts(List.of(
                        new ManagedAgentProperties.RuntimeBroker.WorkspaceMount("tenant", "storage", "/not-mounted"))),
                p -> p.getRuntimeBroker().setVerifiedWorkspaceRecoveryEnabled(true));
        for (var configure : forbidden) {
            var invalid = properties("external-workspace");
            invalid.getHarness().setEnabled(true);
            invalid.getSessionStore().setEnabled(true);
            invalid.getHarness().setWorkspaceFilesEnabled(true);
            configure.accept(invalid);
            assertFalse(invalid.isExternalWorkspaceFilesConfigured());
            assertThrows(IllegalStateException.class, invalid::validateForPreflight);
        }
    }

    // 【補足】運用者が --check の出力で目にする文言を完全一致で固定するテスト。文言を変えるとドキュメントや
    // 運用手順との齟齬が生じるため、意図しない変更をここで検出する。external-workspace では
    // 前提条件（external-prerequisite）の WARN 行が出て、scratch では出ないことも確認する。
    @Test
    void theOperatorVisibleTextOfBothExternalKindsIsPinned() {
        var workspace = brokerCheck(properties(
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE));
        assertEquals("external-workspace configuration accepted; provider reachability,"
                + " worker attestation and storage registration are checked on first use",
                workspace.detail());
        var scratch = brokerCheck(scratchProperties());
        assertEquals("external-scratch configuration accepted; provider reachability,"
                + " worker attestation and storage registration are checked on first use",
                scratch.detail());
        // Configurable is not usable: the prerequisite WARN must say so.
        // 設定できても利用できるとは限らない。前提条件の WARN にその点を明記する。
        var warn = ManagedAgentPreflight.brokerChecks(properties(
                        com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE))
                .stream().filter(check -> check.name().equals("external-prerequisite"))
                .findFirst().orElseThrow();
        assertEquals(ManagedAgentPreflight.Status.WARN, warn.status());
        assertTrue(warn.detail().contains("files are disabled or incompletely configured"), warn.detail());
        assertTrue(warn.detail().contains("new Hosted files Sessions fail closed"), warn.detail());
        assertTrue(ManagedAgentPreflight.brokerChecks(scratchProperties()).stream()
                        .noneMatch(check -> check.name().equals("external-prerequisite")),
                "the scratch profile is not a prerequisite");
    }

    // 【補足】"external-" で始まるが未知の種類（タイプミス）を指定した場合、似た名前に寄せず FAIL にすること
    // （fail closed）、メッセージに既知の種類と、プロバイダー JAR を追加せよという修正案が含まれることを確認する。
    @Test
    void anUnknownExternalKindStillFailsClosed() {
        var broker = brokerCheck(properties("external-workspace-typo"));
        assertEquals(ManagedAgentPreflight.Status.FAIL, broker.status());
        assertTrue(broker.detail().contains("Runtime provider is not installed: external-workspace-typo"),
                broker.detail());
        assertTrue(broker.detail().contains("external-scratch"), broker.detail());
        assertTrue(broker.detail().contains("external-workspace"), broker.detail());
        assertTrue(broker.fix().contains("provider JAR"), broker.fix());
    }

    // 【補足】scratch 型でワークスペースファイルを有効にしたときの拒否メッセージ（出荷済みの文言）が変わっていないことを確認する。
    @Test
    void theShippedScratchRefusalWordingIsUnchanged() {
        var properties = scratchProperties();
        properties.getHarness().setWorkspaceFilesEnabled(true);
        var error = assertThrows(IllegalStateException.class, properties::validateForPreflight);
        assertTrue(error.getMessage().contains("scratch Sessions only"), error.getMessage());
    }

    private static ManagedAgentProperties scratchProperties() {
        return properties(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH);
    }
}
