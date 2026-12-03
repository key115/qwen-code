package com.alibaba.qwen.code.runtimebroker.host;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: MacOsHostIdentity（host パッケージ）の単体テスト。
// MacOsHostIdentity は macOS 上でハードウェア UUID・起動 ID・ボリューム UUID・ファイル作成時刻などを
// ioreg / diskutil / stat 等の OS コマンドで読み取り、「同じホスト・同じストレージか」を判定する材料にする。
// テストは 2 種類ある:
// - parseXxx() 系: コマンド出力の文字列を直接渡し、正常形と不正形（欠落・重複・全 0・形式違い）を検証する（どの OS でも実行）。
// - @EnabledOnOs(OS.MAC) 付き: 実際の macOS コマンドを呼ぶ統合的な確認（macOS でのみ実行され、他 OS ではスキップ）。
// 識別情報を誤って受け入れると、別のマシンやすり替えられたディレクトリを同一とみなしてしまうため、
// 「曖昧なら失敗」という方針を細かく確認している。
class MacOsHostIdentityTest {
    // 【補足】テスト用の固定ハードウェア UUID（形式が正しい任意の値）。
    private static final String UUID = "ABCDEF01-2345-6789-ABCD-EF0123456789";

    // 【補足】diskutil の plist 出力からボリューム UUID を取り出す parseVolumeUuid() の検証。
    // 正常時は UUID を「ハイフン除去＋小文字」の 32 桁 16 進に正規化して返す。
    // 次の場合は IOException: DeviceNode か VolumeUUID の欠落、どちらかの重複（曖昧）、
    // UUID 形式でない、全 0 の UUID、期待したデバイス（/dev/disk4s1）と出力のデバイスが一致しない。
    @Test
    void volumeUuidRequiresOneUuidAndTheResolvedDevice() throws Exception {
        String device = "<key>DeviceNode</key><string>/dev/disk3s1</string>";
        String volume = "<key>VolumeUUID</key><string>" + UUID + "</string>";
        assertEquals(UUID.replace("-", "").toLowerCase(java.util.Locale.ROOT),
                MacOsHostIdentity.parseVolumeUuid(device + volume, "/dev/disk3s1"));
        for (String output : new String[] {device, volume, device + volume + volume,
                device + device + volume, device + volume.replace(UUID, "not-a-uuid"),
                device + volume.replace(UUID, "00000000-0000-0000-0000-000000000000")}) {
            assertThrows(IOException.class, () -> MacOsHostIdentity.parseVolumeUuid(output, "/dev/disk3s1"));
        }
        assertThrows(IOException.class, () -> MacOsHostIdentity.parseVolumeUuid(device + volume, "/dev/disk4s1"));
    }

    // 【補足】（macOS のみ）NativeStorageIdentityReader の 2 つの読み方を比較する。
    // read() は device にボリューム UUID を使う安定版、readLegacy() は device に数値のデバイス番号（unix:dev）を使う旧方式。
    // device の表現だけが異なり、inode・作成時刻・ホスト ID は一致することを確認する。
    // さらに fileIdentity() の書式（"macos-volume/1:<UUID>:..."）と、シンボリックリンクを拒否することも確認する。
    // @TempDir は JUnit が用意して後始末する一時ディレクトリ。toRealPath() で /var → /private/var 等の実パスに解決する。
    @EnabledOnOs(OS.MAC)
    @Test
    void nativeVolumeIdentityAndNumericIdentityUseTheSameInode(@org.junit.jupiter.api.io.TempDir Path directory)
            throws Exception {
        Path root = directory.toRealPath();
        var reader = new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader();
        var stable = reader.read(root);
        var numeric = reader.readLegacy(root);
        assertEquals(MacOsHostIdentity.volumeUuid(root), stable.device());
        assertTrue(stable.device().matches("[0-9a-f]{32}"));
        assertEquals(Long.toUnsignedString(((Number) Files.getAttribute(root, "unix:dev")).longValue()), numeric.device());
        assertEquals(stable.inode(), numeric.inode());
        assertEquals(stable.birthTime(), numeric.birthTime());
        assertEquals(stable.hostId(), numeric.hostId());
        assertTrue(MacOsHostIdentity.fileIdentity(root).startsWith("macos-volume/1:" + stable.device() + ":"));
        Path link = root.resolve("link");
        Files.createSymbolicLink(link, root);
        assertThrows(IOException.class, () -> MacOsHostIdentity.fileIdentity(link));
    }

    // 【補足】（macOS のみ）識別情報を調べている最中に、ディレクトリ直下でファイルの作成・削除が続いても
    // 読み取りが失敗せず、毎回同じ device / inode / 作成時刻を返すことを確認する。
    // 1. 別スレッド（デーモンスレッド）で "probe-churn" ファイルの削除・作成を繰り返し、ルートの mtime を変化させ続ける
    // 2. その間に read() を 3 回呼び、結果が一致することを確認する
    // 3. mtime が実際に変化していた（＝負荷が本当にかかっていた）ことも確認する
    // MacOsHostIdentity は前後比較ですり替えを検出するが、mtime の変化まで「すり替え」とみなすと
    // ワーカーが書き込み中のワークスペースで誤検出してしまうため、この確認が必要。
    @EnabledOnOs(OS.MAC)
    @Timeout(60)
    @Test
    void identityProbeToleratesChildEntryWritesDuringTheProbe(@org.junit.jupiter.api.io.TempDir Path directory)
            throws Exception {
        Path root = directory.toRealPath();
        var reader = new com.alibaba.qwen.code.runtimebroker.provisioning.NativeStorageIdentityReader();
        Thread writer = new Thread(() -> {
            try {
                while (!Thread.currentThread().isInterrupted()) {
                    Path child = root.resolve("probe-churn");
                    Files.deleteIfExists(child);
                    Files.createFile(child);
                }
            } catch (IOException directoryRemovedAfterTheTest) {
                Thread.currentThread().interrupt();
            }
        });
        writer.setDaemon(true);
        writer.start();
        try {
            FileTime mtimeBefore = Files.getLastModifiedTime(root);
            var first = reader.read(root);
            for (int i = 0; i < 2; i++) {
                var next = reader.read(root);
                assertEquals(first.device(), next.device());
                assertEquals(first.inode(), next.inode());
                assertEquals(first.birthTime(), next.birthTime());
            }
            assertTrue(Files.getLastModifiedTime(root).compareTo(mtimeBefore) > 0,
                    "child-entry writes must churn the root mtime during the probes");
        } finally {
            writer.interrupt();
            writer.join(5000);
        }
    }

    // 【補足】ioreg の出力からハードウェア UUID を取り出すとき、大文字・ハイフンを含む元の表記のまま返すことを確認する。
    // ストレージマーカーに記録済みの値と比較されるため、正規化して表記が変わると一致しなくなる。
    @Test
    void preservesHardwareUuidBytesUsedByTheStorageMarker() throws Exception {
        assertEquals(UUID, MacOsHostIdentity.parseMachineId("  \"IOPlatformUUID\" = \"" + UUID + "\"\n"));
    }

    // 【補足】stat 出力 "デバイス|inode|秒.ナノ秒" から作成時刻を求める parseBirthTime() の検証。
    // 正常時はナノ秒まで保持した ISO-8601 文字列になる。
    // 拒否するケース: 時刻 0、inode やデバイスが期待値と違う（対象がすり替わった）、
    // ナノ秒が 9 桁でない、数値でない、桁あふれ、余分なフィールドがある。
    @Test
    void storageBirthTimeKeepsNanosecondsAndRejectsChangedOrMissingIdentity() throws Exception {
        assertEquals("2026-10-17T04:11:37.245844403Z",
                MacOsHostIdentity.parseBirthTime("1|2|1792210297.245844403", "1", "2"));
        for (String output : new String[] {"1|2|0.000000000", "1|3|1792210297.245844403",
                "2|2|1792210297.245844403", "1|2|1792210297.2", "1|2|not-a-time",
                "1|2|999999999999999999999999.000000001", "1|2|1792210297.245844403|extra"}) {
            assertThrows(IOException.class, () -> MacOsHostIdentity.parseBirthTime(output, "1", "2"));
        }
    }

    // 【補足】ハードウェア UUID が空・UUID 形式でない・全 0・2 回出現（曖昧）の場合は IOException になることを確認する。
    @Test
    void refusesMissingMalformedZeroOrAmbiguousHardwareIdentity() {
        for (String output : new String[] {"", "\"IOPlatformUUID\" = \"unknown\"",
                "\"IOPlatformUUID\" = \"00000000-0000-0000-0000-000000000000\"",
                "\"IOPlatformUUID\" = \"" + UUID + "\"\n\"IOPlatformUUID\" = \"" + UUID + "\""}) {
            assertThrows(IOException.class, () -> MacOsHostIdentity.parseMachineId(output));
        }
    }

    // 【補足】コマンド実行ヘルパー read() の失敗系。終了コードが非 0（/usr/bin/false）や
    // 実行ファイルが存在しない場合に IOException になることを確認する。
    // 実際の macOS コマンドは使わないので Linux でも実行できる。
    @EnabledOnOs({OS.MAC, OS.LINUX})
    @Test
    void refusesFailedProbes() {
        assertThrows(IOException.class, () -> MacOsHostIdentity.read("/usr/bin/false"));
        assertThrows(IOException.class, () -> MacOsHostIdentity.read("/qwen-missing-native-probe"));
    }

    // 【補足】応答しないコマンド（20 秒の sleep）を、read() 内部のタイムアウト（5 秒）で打ち切り、
    // 専用の MacOsIdentityProbeTimeoutException を投げることを確認する。
    // @Timeout(10) はテスト自体の上限で、内部タイムアウトが効かずハングした場合にテストを失敗させる保険。
    @EnabledOnOs({OS.MAC, OS.LINUX})
    @Timeout(10)
    @Test
    void timesOutAndStopsAnUnresponsiveProbe() {
        MacOsIdentityProbeTimeoutException timeout = assertThrows(
                MacOsIdentityProbeTimeoutException.class,
                () -> MacOsHostIdentity.read("/bin/sleep", "20"));
        assertEquals("macOS native identity probe timed out", timeout.getMessage());
    }

    // 【補足】（macOS のみ）実機でハードウェア UUID と起動 ID を読み、UUID 形式であること、
    // 2 回呼んでも同じ値が返る（安定している）ことを確認する。
    @EnabledOnOs(OS.MAC)
    @Test
    void readsStableNativeHardwareAndBootIdentity() throws Exception {
        String machine = MacOsHostIdentity.machineId();
        assertTrue(machine.matches("[0-9a-fA-F-]{36}"));
        assertEquals(machine, MacOsHostIdentity.machineId());
        String boot = MacOsHostIdentity.bootId();
        assertTrue(boot.matches("[0-9a-f-]{36}"));
        assertEquals(boot, MacOsHostIdentity.bootId());
    }
}
