package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import org.junit.jupiter.api.Test;

import java.nio.file.Files;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.mockStatic;

// 【補足】このファイルの役割: LocalRuntimeStore（永続モードのワーカー登録を保存する状態ディレクトリ）と、
// そのホスト識別子 HostIdentity（hostId = /etc/machine-id、bootId = /proc/sys/kernel/random/boot_id、
// PID/時刻名前空間 = /proc/self/ns/pid・time のリンク先）のテスト。
// 主な観点:
// - 状態ディレクトリの検証は既存の権限を書き換えず、所有者専用（rwx------）でなければ拒否する
// - macOS 形式の名前空間は pid/time の両方が "macos" でなければならない
// - 識別子を取得できない環境では、原因と回避策（設定プロパティ名）を含むエラーメッセージを出す
// Files の static メソッドは Mockito の mockStatic でモックし、/etc や /proc の内容を差し替えている
// （CALLS_REAL_METHODS: 指定したメソッド以外は本物を呼ぶ）。
class LocalRuntimeStoreTest {
    // 【補足】RuntimeStateFiles.validateDirectory の確認:
    // 1. 存在しないディレクトリは IOException で、作成もしない
    // 2. 他ユーザーが読める権限（rwxr-xr-x）は IOException で、権限は変更しない
    // 3. rwx------ なら、user.name が passwd に存在しない名前でも通る（所有者はユーザー名でなく実際の UID で判定）
    // 4. 検証によってディレクトリ内にファイルが作られない
    @org.junit.jupiter.api.condition.DisabledOnOs(org.junit.jupiter.api.condition.OS.WINDOWS)
    @Test
    void preflightChecksExistingPrivateStateWithoutChangingIt(
            @org.junit.jupiter.api.io.TempDir Path directory) throws Exception {
        Path state = directory.toRealPath().resolve("state");
        assertThrows(java.io.IOException.class,
                () -> com.alibaba.qwen.code.runtimebroker.host.RuntimeStateFiles.validateDirectory(state));
        assertTrue(Files.notExists(state));
        var permissions = PosixFilePermissions.fromString("rwxr-xr-x");
        Files.createDirectory(state);
        Files.setPosixFilePermissions(state, permissions);
        assertThrows(java.io.IOException.class,
                () -> com.alibaba.qwen.code.runtimebroker.host.RuntimeStateFiles.validateDirectory(state));
        assertEquals(permissions, Files.getPosixFilePermissions(state));
        Files.setPosixFilePermissions(state, PosixFilePermissions.fromString("rwx------"));
        String user = System.getProperty("user.name");
        System.setProperty("user.name", "qwen-unresolvable-user-4242");
        try {
            com.alibaba.qwen.code.runtimebroker.host.RuntimeStateFiles.validateDirectory(state);
        } finally {
            System.setProperty("user.name", user);
        }
        try (var entries = Files.list(state)) {
            assertEquals(0, entries.count());
        }
    }

    // 【補足】片方だけ "macos" の名前空間（Linux 形式との混在）は不正な識別子として拒否する。
    @Test
    void macNamespacesMustBePaired() {
        var host = DurableLocalProcessRuntimeProvisionerTest.HOST;
        assertThrows(IllegalArgumentException.class, () -> new LocalRuntimeStore.HostIdentity(
                host.hostId(), host.bootId(), "macos", host.timeNamespace()));
        assertThrows(IllegalArgumentException.class, () -> new LocalRuntimeStore.HostIdentity(
                host.hostId(), host.bootId(), host.pidNamespace(), "macos"));
    }

    // 【補足】macOS 実機専用。実際の識別子が macOS 形式で、2 回取得しても同じ（安定している）こと、
    // 信頼済み再起動復旧を有効にした永続プロビジョナーを作れることを確認する。
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.MAC)
    @Test
    void nativeMacIdentitySupportsOptInTrustedReboot(@org.junit.jupiter.api.io.TempDir Path directory) throws Exception {
        var identity = LocalRuntimeStore.HostIdentity.current();
        assertEquals("macos", identity.pidNamespace());
        assertEquals("macos", identity.timeNamespace());
        assertEquals(identity, LocalRuntimeStore.HostIdentity.current());
        try (var provider = LocalProcessRuntimeProvisioner.durable(List.of("must-not-run"), directory.toRealPath(),
                new HttpRuntimeTransport(), true)) {
            assertTrue(Files.isDirectory(directory));
        }
    }

    // 【補足】以下 3 つはエラーメッセージのテスト。識別子が取れないとき、OS 名や読み取り元（/etc/machine-id）と、
    // 無効化するための 2 つの設定（durable-local-process / runtime-broker.trusted-local-reboot-recovery）を
    // メッセージに含めることで、運用者が自力で対処できるようにする。
    // assumeFalse は条件が成り立つとテストをスキップする（Linux 上ではこのテストを実行しない）。
    @Test
    void nonLinuxReportsThePlatformAndBothOptOutProperties() {
        String os = System.getProperty("os.name");
        org.junit.jupiter.api.Assumptions.assumeFalse("Linux".equals(os));
        IllegalStateException error = assertThrows(IllegalStateException.class,
                LocalRuntimeStore.HostIdentity::linux);
        assertTrue(error.getMessage().contains(os), error::getMessage);
        assertTrue(error.getMessage().contains("durable-local-process"), error::getMessage);
        assertTrue(error.getMessage().contains("runtime-broker.trusted-local-reboot-recovery"),
                error::getMessage);
    }

    @Test
    void identityUnavailableCarriesSourcesAndBothOptOuts() {
        IllegalStateException error = LocalRuntimeStore.HostIdentity
                .identityUnavailable(new IllegalArgumentException("malformed probe"));
        assertTrue(error.getMessage().contains("/etc/machine-id"), error::getMessage);
        assertTrue(error.getMessage().contains("durable-local-process"), error::getMessage);
        assertTrue(error.getMessage().contains("runtime-broker.trusted-local-reboot-recovery"),
                error::getMessage);
    }

    // 【補足】Linux 以外のマシンで os.name を一時的に "Linux" に偽装し、/proc などの読み取り失敗時も
    // 共通のメッセージになることを確認する。finally で元の値に戻し、他のテストへの影響を防ぐ。
    @Test
    void linuxReadFailureUsesTheSameSharedMessage() {
        String os = System.getProperty("os.name");
        org.junit.jupiter.api.Assumptions.assumeFalse("Linux".equals(os));
        System.setProperty("os.name", "Linux");
        try {
            IllegalStateException error = assertThrows(IllegalStateException.class,
                    LocalRuntimeStore.HostIdentity::linux);
            assertTrue(error.getMessage().contains("/etc/machine-id"), error::getMessage);
            assertTrue(error.getMessage().contains("runtime-broker.trusted-local-reboot-recovery"),
                    error::getMessage);
        } finally {
            System.setProperty("os.name", os);
        }
    }

    // 【補足】HostIdentity.linux() が、決められた 4 つのファイル/シンボリックリンクから識別子を組み立てることを、
    // Files をモックして確認する（末尾の改行は取り除かれる）。
    @org.junit.jupiter.api.condition.DisabledOnOs(org.junit.jupiter.api.condition.OS.WINDOWS)
    @Test
    void linuxIdentityDiscoveryUsesTheRequiredFilesystemSources() {
        var expected = DurableLocalProcessRuntimeProvisionerTest.HOST;
        try (var files = mockStatic(Files.class, CALLS_REAL_METHODS)) {
            files.when(() -> Files.readString(Path.of("/etc/machine-id")))
                    .thenReturn(expected.hostId() + "\n");
            files.when(() -> Files.readString(Path.of("/proc/sys/kernel/random/boot_id")))
                    .thenReturn(expected.bootId() + "\n");
            files.when(() -> Files.readSymbolicLink(Path.of("/proc/self/ns/pid")))
                    .thenReturn(Path.of(expected.pidNamespace()));
            files.when(() -> Files.readSymbolicLink(Path.of("/proc/self/ns/time")))
                    .thenReturn(Path.of(expected.timeNamespace()));
            assertEquals(expected, LocalRuntimeStore.HostIdentity.linux());
        }
    }

    // 【補足】/etc/machine-id が無い場合は、代わりの値を作らず失敗する（原因の NoSuchFileException を保持）。
    // 適当な値で代用すると、別マシンの記録を自分のものと誤認する恐れがあるため。
    @Test
    void missingMachineIdCannotSupplyTrustedLinuxIdentity() {
        Path machineId = Path.of("/etc/machine-id");
        try (var files = mockStatic(Files.class, CALLS_REAL_METHODS)) {
            files.when(() -> Files.readString(machineId))
                    .thenThrow(new NoSuchFileException(machineId.toString()));
            IllegalStateException error = assertThrows(IllegalStateException.class,
                    LocalRuntimeStore.HostIdentity::linux);
            assertTrue(error.getCause() instanceof NoSuchFileException);
        }
    }

    // 【補足】Linux 実機で、4 つの情報源がすべて読める場合に限り（読めなければスキップ）、
    // hostId が machine-id と一致し、2 回取得しても同じ識別子になることを確認する。
    @org.junit.jupiter.api.condition.EnabledOnOs(org.junit.jupiter.api.condition.OS.LINUX)
    @Test
    void nativeLinuxIdentityIsStableOnSupportedHosts() throws Exception {
        for (String source : List.of("/etc/machine-id", "/proc/sys/kernel/random/boot_id",
                "/proc/self/ns/pid", "/proc/self/ns/time")) {
            org.junit.jupiter.api.Assumptions.assumeTrue(Files.isReadable(Path.of(source)),
                    "Native durable identity source unavailable: " + source);
        }
        var identity = LocalRuntimeStore.HostIdentity.linux();
        assertEquals(Files.readString(Path.of("/etc/machine-id")).strip(), identity.hostId());
        assertEquals(identity, LocalRuntimeStore.HostIdentity.linux());
    }

    // The store owns Posix permissions; Windows has none to validate against.
    // ストアが管理するのは POSIX の権限であり、Windows には検証対象となるその権限がない。
    // 【補足】Broker の実行ユーザーが passwd データベースで名前解決できない環境（コンテナで任意 UID を使う等）でも、
    // 状態ディレクトリを作成できることを確認する。
    @org.junit.jupiter.api.condition.DisabledOnOs(org.junit.jupiter.api.condition.OS.WINDOWS)
    @Test
    void brokerUserNeedNotResolveByNameInThePasswdDatabase(
            @org.junit.jupiter.api.io.TempDir Path directory) throws Exception {
        // LocalRuntimeStore rejects symlinked ancestors (e.g. /var on macOS).
        // LocalRuntimeStore は、macOS の /var など、シンボリックリンクを含む上位パスを拒否する。
        Path state = directory.toRealPath().resolve("state");
        String user = System.getProperty("user.name");
        System.setProperty("user.name", "qwen-unresolvable-user-4242");
        try {
            new LocalRuntimeStore(state, DurableLocalProcessRuntimeProvisionerTest.HOST);
        } finally {
            System.setProperty("user.name", user);
        }
        assertTrue(Files.isDirectory(state), "state directory created");
    }
}
