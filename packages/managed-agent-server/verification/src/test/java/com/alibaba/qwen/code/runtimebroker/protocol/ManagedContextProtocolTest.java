package com.alibaba.qwen.code.runtimebroker.protocol;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.ManagedRuntimeAttestationConformanceTest;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.provisioning.local.LocalProcessRuntimeProvisioner;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: managed-context/1 プロトコル（Runtime Broker と Runtime Worker の間で
// 「どの Workspace の文脈で起動したか」を受け渡す JSON 契約）の実装 ManagedContextProtocol
// （contracts/.../protocol/ManagedContextProtocol.java）を検証するテスト。
// - 共有フィクスチャ managed-context-v1.fixtures.json（TypeScript 側の Worker 実装とも共有される契約データ）
//   を読み込み、Java 実装が同じ判定・同じ JSON バイト列を作ることを確認する。
// - Boot（起動情報）の不変性・トークン秘匿、managed context のオプトイン、入力検証も確認する。
// request()/seed()/binding() は public static なので、他のテスト（Runtime プロビジョナー系）からも
// 共通のテストデータとして再利用される。
public class ManagedContextProtocolTest {
    // 【補足】小数を BigDecimal で読む設定。double に丸められると、フィクスチャとの JSON 比較で
    // 微妙な数値差が見逃されたり誤検出されたりするため。
    private static final ObjectMapper JSON = new ObjectMapper()
            .enable(DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS);

    // 【補足】フィクスチャの bootCases / readyCases を全件回し、valid=true は例外なし、
    // valid=false は例外ありになることを確認する。本番の検証ルール（validateBoot / ready）を
    // そのまま使うので、契約データと実装のずれをここで検知できる。
    // ready は Boot と同じ runtimeInstanceId・epoch を返し、URL が絶対 URL であることも確認する。
    @Test
    void validatesEverySharedBootAndReadyFixtureWithProductionRules()
            throws Exception {
        JsonNode suite = fixtures();
        for (JsonNode item : suite.required("bootCases")) {
            String id = item.required("id").asText();
            if (item.required("valid").asBoolean()) {
                assertDoesNotThrow(() -> ManagedContextProtocol.validateBoot(
                        map(item.required("boot"))), id);
            } else {
                assertThrows(Exception.class, () -> ManagedContextProtocol
                        .validateBoot(map(item.required("boot"))), id);
            }
        }
        ManagedContextProtocol.Boot boot = ManagedContextProtocol.parseBoot(
                map(suite.required("boot")));
        for (JsonNode item : suite.required("readyCases")) {
            String id = item.required("id").asText();
            if (item.required("valid").asBoolean()) {
                ManagedContextProtocol.Ready ready = assertDoesNotThrow(
                        () -> ManagedContextProtocol.ready(
                                map(item.required("ready")), boot), id);
                assertEquals(boot.runtimeInstanceId(), ready.runtimeInstanceId(), id);
                assertEquals(boot.epoch(), ready.epoch(), id);
                assertTrue(ready.url().isAbsolute(), id);
            } else {
                assertThrows(Exception.class, () -> ManagedContextProtocol.ready(
                        map(item.required("ready")), boot), id);
            }
        }
    }

    // 【補足】Broker が生成する JSON（installation 要求・receipt 期待値・boot・attestation 応答）が
    // フィクスチャと完全一致することを確認する。parseBoot(toWire()) の往復でも同じ JSON に戻ることを
    // 確認し、シリアライズ/デシリアライズで情報が落ちないことを保証する。
    // 一致しないと TypeScript 側 Worker との相互運用が壊れる（署名やダイジェスト比較が失敗する）。
    @Test
    void encodesInstallationAndReceiptExactlyLikeTheSharedFixture()
            throws Exception {
        JsonNode suite = fixtures();
        JsonNode expected = suite.required("installationSequences").get(0)
                .required("steps").get(0);
        ContextBinding binding = binding();
        assertEquals(expected.required("request"), JSON.readTree(JsonCodec.encode(
                ManagedContextProtocol.installation(request(), "op-1", "session-1", binding))));
        assertEquals(expected.required("expected").required("body"), JSON.readTree(JsonCodec.encode(
                ManagedContextProtocol.receipt(seed(), "op-1", "session-1", binding))));
        ManagedContextProtocol.Boot boot = ManagedContextProtocol.boot(request(), seed());
        assertEquals(suite.required("boot"), JSON.readTree(JsonCodec.encode(boot.toWire())));
        assertEquals(suite.required("boot"), JSON.readTree(JsonCodec.encode(
                ManagedContextProtocol.parseBoot(boot.toWire()).toWire())));
        assertEquals(suite.required("attestationResponse"), JSON.readTree(JsonCodec.encode(
                ManagedContextProtocol.attestationResponse(boot.toWire()))));
    }

    // 【補足】Boot が managedExtensions 設定を「スナップショット（防御的コピー）」として保持することを確認する。
    // Linux 用・Developer 用の 2 種類の能力ダイジェストそれぞれについて:
    // 1. 元の Map を後から書き換えても Boot 内の値は変わらない
    // 2. toWire() → parseBoot() の往復で等価な Boot に戻る
    // 3. toString() に秘密のトークン（fixture-token）が含まれない（ログ漏えい防止）
    // 4. managedExtensions() は変更不可（UnsupportedOperationException）
    // 5. parseBoot に渡した生 Map を後から書き換えても、解析済み Boot の mountRoot は変わらない
    @Test
    void typedBootSnapshotsExtensionsAndRedactsToken() {
        String cacheDirectory = Path.of("managed-cache").toAbsolutePath().toString();
        String cgroupRoot = Path.of("managed-cgroup").toAbsolutePath().toString();
        for (String digest : List.of(
                ManagedExtensionExecutionProfile.LINUX_CAPABILITY_DIGEST,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST)) {
            Map<String, Object> configuration = new LinkedHashMap<>(
                    ManagedExtensionExecutionProfile.configuration(digest,
                            cacheDirectory,
                            ManagedExtensionExecutionProfile.LINUX_CAPABILITY_DIGEST
                                    .equals(digest) ? cgroupRoot : null));
            Map<String, Object> original = Map.copyOf(configuration);
            ManagedContextProtocol.Boot boot = ManagedContextProtocol.boot(
                    request(digest), seed(), configuration);
            configuration.put("cacheDirectory", "/tmp/changed");
            assertEquals(original, boot.managedExtensions());
            assertEquals(boot, ManagedContextProtocol.parseBoot(boot.toWire()));
            assertFalse(boot.toString().contains(seed().getToken()));
            assertThrows(UnsupportedOperationException.class,
                    () -> boot.managedExtensions().put("enabled", false));
            Map<String, Object> raw = new LinkedHashMap<>(boot.toWire());
            ManagedContextProtocol.Boot parsed = ManagedContextProtocol.parseBoot(raw);
            raw.put("mountRoot", "/tmp/changed");
            assertEquals("/runtime/workspaces/workspace-a", parsed.mountRoot());
        }
    }

    // 【補足】Developer 用プロファイルでも、明示的に設定された cgroupRoot（Linux のリソース制限グループの
    // ルートディレクトリ）が Boot に落とされずに残ることを確認する（回帰テスト）。
    @Test
    void preservesDeveloperExtensionCgroupRootAdmission() {
        String cacheDirectory = Path.of("managed-cache").toAbsolutePath().toString();
        String cgroupRoot = Path.of("managed-cgroup").toAbsolutePath().toString();
        Map<String, Object> configuration = new LinkedHashMap<>(
                ManagedExtensionExecutionProfile.configuration(
                        ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST,
                        cacheDirectory, null));
        configuration.put("cgroupRoot", cgroupRoot);
        var boot = ManagedContextProtocol.boot(request(
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST),
                seed(), configuration);
        assertEquals(cgroupRoot, boot.managedExtensions().get("cgroupRoot"));
    }

    // 【補足】managed context は「オプトイン」方式であることを確認する。
    // - legacy: storageId 解決関数なし → 従来どおり managed context ではない要求を作る
    // - managed: スコープから storageId を返す関数あり → managed context の要求を作る
    // - empty: 関数はあるが null を返す → 黙って legacy に戻さず IllegalArgumentException
    //   （設定ミスで隔離されていない Runtime が起動するのを防ぐ）
    // 後半では workspaceGeneration が正規の 10 進数でない値（先頭ゼロ・符号・アラビア数字・long 超過）や、
    // managed context に対応しない provider "static" を RuntimeProvisionRequest が拒否することを確認する。
    // try-with-resources（Java の try (...) 構文）でプロビジョナーを確実に close する。
    @Test
    void optInCannotSilentlyFallBackOrAcceptInvalidScope() {
        try (LocalProcessRuntimeProvisioner legacy = new LocalProcessRuntimeProvisioner(
                List.of("node"), Path.of("."), new HttpRuntimeTransport());
                LocalProcessRuntimeProvisioner managed = new LocalProcessRuntimeProvisioner(
                        List.of("node"), Path.of("."), new HttpRuntimeTransport(),
                        scope -> "storage://pvc/workspace-a");
                // 【補足】storageId を null で返すケース（オプトインしたのに解決できない設定ミス）。
                LocalProcessRuntimeProvisioner empty = new LocalProcessRuntimeProvisioner(
                        List.of("node"), Path.of("."), new HttpRuntimeTransport(), scope -> null)) {
            assertFalse(legacy.createRequest(request().getScope(), null).isManagedContext());
            assertTrue(managed.createRequest(request().getScope(), null).isManagedContext());
            assertThrows(IllegalArgumentException.class,
                    () -> empty.createRequest(request().getScope(), null));
        }
        for (String generation : List.of("01", "+1", "١", "9223372036854775808")) {
            assertThrows(IllegalArgumentException.class, () -> new RuntimeProvisionRequest(
                    new RuntimeScope("tenant-a", "workspace-a", generation,
                            "/root", "sha256:" + "a".repeat(64), "workspace"),
                    null, "local-process", "storage"));
        }
        assertThrows(IllegalArgumentException.class, () -> new RuntimeProvisionRequest(
                request().getScope(), null, "static", "storage"));
    }

    // 【補足】installation 要求の入力検証を、Worker へ送信する前に行うことを確認する。
    // 1. 中国語やサロゲートペア（𝄞）を含む sessionId は JSON 往復でそのまま保たれる
    // 2. 片割れサロゲート（\ud800 等）・NUL 文字・513 文字以上の sessionId は拒否
    // 3. binding の workspaceId が要求と異なる（workspace-b）場合は拒否（別 Workspace の文脈混入防止）
    // 4. 不正な UTF-8 バイト列の parse は RuntimeBrokerException
    // 5. 4.0000000000000000001 のような「ほぼ整数」の小数は epoch=4 と一致しない（BigDecimal で厳密比較）
    @Test
    void installationPreservesUnicodeAndRejectsMalformedSessionBeforeSending() {
        String sessionId = "会话-𝄞";
        Map<String, Object> body = ManagedContextProtocol.installation(request(),
                "op", sessionId, binding());
        assertEquals(sessionId, ManagedContextProtocol.parse(JsonCodec.encode(body)).get("sessionId"));
        for (String invalid : List.of("\ud800", "\udfff", "x\0y", "a".repeat(513))) {
            assertThrows(IllegalArgumentException.class, () -> ManagedContextProtocol.installation(
                    request(), "op", invalid, binding()));
        }
        // 【補足】要求は workspace-a なのに binding は workspace-b という不整合ケース。
        assertThrows(IllegalArgumentException.class, () -> ManagedContextProtocol.installation(
                request(), "op", sessionId, new ContextBinding("tenant-a", "workspace-b",
                        7, "storage://pvc/workspace-a", "", "config", 1)));
        // 【補足】0xff は UTF-8 として不正なバイト。
        assertThrows(RuntimeBrokerException.class,
                () -> ManagedContextProtocol.parse(new byte[] {(byte) 0xff}));
        Map<String, Object> fractional = ManagedContextProtocol.parse(
                "{\"epoch\":4.0000000000000000001}".getBytes(StandardCharsets.UTF_8));
        assertThrows(RuntimeBrokerException.class,
                () -> ManagedContextProtocol.verify(fractional, Map.of("epoch", 4)));
    }

    // 【補足】以下はテストデータを作るヘルパー。値はフィクスチャ JSON の内容と一致させてある
    // （tenant-a / workspace-a / 世代 7 / epoch 4 など）。変えるとフィクスチャ比較が失敗する。
    public static RuntimeProvisionRequest request() {
        return request("sha256:" + "a".repeat(64));
    }

    // 【補足】RuntimeScope の引数は順に テナント ID・Workspace ID・Workspace 世代・
    // 作業ディレクトリ（canonicalCwd）・能力ダイジェスト・スコープ種別。
    // RuntimeProvisionRequest の最後の 2 引数は provider 名と storageId。
    private static RuntimeProvisionRequest request(String capabilityDigest) {
        return new RuntimeProvisionRequest(new RuntimeScope("tenant-a", "workspace-a",
                "7", "/runtime/workspaces/workspace-a", capabilityDigest,
                "workspace"), null, "local-process", "storage://pvc/workspace-a");
        // 【補足】2 番目の引数 null は isolationKey（分離キー）。Workspace 分離では不要なので null。
    }

    // 【補足】プロビジョニング 1 回分の識別子群（provisionId・runtimeInstanceId・bootId・leaseId・epoch・token）。
    public static RuntimeProvisionSeed seed() {
        return new RuntimeProvisionSeed("provision-01", "runtime-01", "boot-01",
                "lease-01", 4, "fixture-token");
    }

    // 【補足】Session に結び付ける文脈（ContextBinding）: テナント・Workspace・世代・storageId・
    // サブディレクトリ・設定ダイジェスト・文脈リビジョン。
    public static ContextBinding binding() {
        return new ContextBinding("tenant-a", "workspace-a", 7,
                "storage://pvc/workspace-a", "services/api", "config:bundle-3@r12", 1);
        // 【補足】storageId は request() と同じ値にしてあり、要求と binding が整合する正常系になる。
    }

    // 【補足】契約ディレクトリ（ManagedRuntimeAttestationConformanceTest.contractDirectory()）から
    // 共有フィクスチャを読み込む。map() は JsonNode を本番 API が受け取る Map<String, Object> に変換する。
    private static JsonNode fixtures() throws Exception {
        return JSON.readTree(ManagedRuntimeAttestationConformanceTest.contractDirectory()
                .resolve("managed-context-v1.fixtures.json").toFile());
    }

    private static Map<String, Object> map(JsonNode value) throws Exception {
        return JSON.readValue(value.toString(), new TypeReference<>() { });
    }
}
