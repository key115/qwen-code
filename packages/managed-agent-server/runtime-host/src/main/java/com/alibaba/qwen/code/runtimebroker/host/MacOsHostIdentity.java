package com.alibaba.qwen.code.runtimebroker.host;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.DateTimeException;
import java.time.Instant;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

// 【補足】このファイルの役割: macOS ホストの「同一性（identity）」を OS コマンドで調べるユーティリティ。
// - machineId(): ハードウェア UUID（ioreg の IOPlatformUUID）。ホストが同じマシンかの判定に使う。
// - bootId(): 起動ごとに変わる UUID（sysctl kern.bootsessionuuid）。再起動の有無を判定するのに使う。
// - volumeUuid()/fileIdentity()/birthTime(): ボリュームやファイルが「すり替わっていないか」を確かめる識別子。
// 主な呼び出し元: runtime-local の LocalRuntimeStore.java（ホスト識別）、
// server の maintenance/WorkspaceIdentityReattestationMain.java（ワークスペース識別の再確認）。
// Linux では /etc/machine-id 等で同じことができるが、macOS には相当するファイルがないためコマンドを使う。
public final class MacOsHostIdentity {
    private static final int MAX_BYTES = 64 * 1024;
    private static final Pattern PLATFORM_UUID = Pattern.compile("\"IOPlatformUUID\"\\s*=\\s*\"([^\"]+)\"");
    // 【補足】ハードウェア UUID は変わらないので、一度取得したら static にキャッシュする（machineId() は synchronized）。
    private static String machineId;

    private MacOsHostIdentity() {}

    public static synchronized String machineId() throws IOException {
        if (machineId == null) {
            machineId = parseMachineId(read("/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"));
        }
        return machineId;
    }

    public static String bootId() throws IOException {
        return uuid(read("/usr/sbin/sysctl", "-n", "kern.bootsessionuuid")).toLowerCase(Locale.ROOT);
    }

    public static String birthTime(Path root, String device, String inode) throws IOException {
        return parseBirthTime(read("/usr/bin/stat", "-f", "%d|%i|%.9FB", "--", root.toString()), device, inode);
    }

    // 【補足】path が載っているボリュームの UUID を diskutil で取得する。
    // 取得の前後でファイル属性（デバイス番号・inode・作成時刻）と正規パスを比較し、
    // 調べている途中でパスが別のものに差し替えられていないか（TOCTOU: 検査と使用の間の競合）を検出する。
    public static String volumeUuid(Path path) throws IOException {
        var before = Files.readAttributes(path, "unix:dev,ino,creationTime", LinkOption.NOFOLLOW_LINKS);
        if (!path.isAbsolute() || !path.equals(path.toRealPath())) {
            throw new IOException("macOS volume path is not canonical");
        }
        String device = Files.getFileStore(path).name();
        if (!device.matches("/dev/disk[0-9]+(?:s[0-9]+)*")) {
            throw new IOException("macOS volume device is unavailable");
        }
        String value = parseVolumeUuid(read("/usr/sbin/diskutil", "info", "-plist", device), device);
        if (!before.equals(Files.readAttributes(path, "unix:dev,ino,creationTime", LinkOption.NOFOLLOW_LINKS))
                || !path.equals(path.toRealPath())) {
            throw new IOException("macOS volume identity changed during its probe");
        }
        return value;
    }

    // 【補足】ファイルの識別子を "macos-volume/1:<ボリューム UUID>:<inode>:<作成時刻>" 形式で返す。
    // シンボリックリンクは拒否する（リンク先が後から変わり得るため識別子として信用できない）。
    public static String fileIdentity(Path path) throws IOException {
        var before = Files.readAttributes(path, "unix:dev,ino,creationTime,isSymbolicLink", LinkOption.NOFOLLOW_LINKS);
        if (Boolean.TRUE.equals(before.get("isSymbolicLink"))) {
            throw new IOException("macOS file identity is a symbolic link");
        }
        String volume = volumeUuid(path);
        if (!before.equals(Files.readAttributes(path,
                "unix:dev,ino,creationTime,isSymbolicLink", LinkOption.NOFOLLOW_LINKS))) {
            throw new IOException("macOS file identity changed during its probe");
        }
        return "macos-volume/1:" + volume + ":"
                + Long.toUnsignedString(((Number) before.get("ino")).longValue()) + ":" + before.get("creationTime");
    }

    static String parseVolumeUuid(String output, String device) throws IOException {
        if (!device.equals(plistString(output, "DeviceNode"))) {
            throw new IOException("macOS volume device changed");
        }
        return uuid(plistString(output, "VolumeUUID")).replace("-", "").toLowerCase(Locale.ROOT);
    }

    // 【補足】diskutil の plist（XML）出力から key に対応する文字列を正規表現で取り出す。
    // 見つからない場合も、複数見つかって曖昧な場合も失敗にする（誤った値を採用しないため）。
    private static String plistString(String output, String key) throws IOException {
        var matcher = Pattern.compile("<key>" + key + "</key>\\s*<string>([^<]+)</string>").matcher(output);
        if (!matcher.find()) {
            throw new IOException("macOS volume " + key + " is unavailable");
        }
        String value = matcher.group(1);
        if (matcher.find()) {
            throw new IOException("macOS volume " + key + " is ambiguous");
        }
        return value;
    }

    // 【補足】stat の出力 "デバイス|inode|秒.ナノ秒" を検証し、作成時刻（birth time）を ISO-8601 文字列で返す。
    // 期待するデバイス・inode と一致しない場合は、対象が入れ替わったとみなして失敗にする。
    static String parseBirthTime(String output, String device, String inode) throws IOException {
        String[] fields = output.split("\\|", -1);
        if (fields.length != 3 || !device.equals(fields[0]) || !inode.equals(fields[1])
                || !fields[2].matches("[0-9]+\\.[0-9]{9}")) {
            throw new IOException("macOS storage identity changed or is unavailable");
        }
        String[] parts = fields[2].split("\\.");
        try {
            Instant birth = Instant.ofEpochSecond(Long.parseLong(parts[0]), Long.parseLong(parts[1]));
            if (!birth.isAfter(Instant.EPOCH)) {
                throw new IOException("macOS storage birth time is unavailable");
            }
            return birth.toString();
        } catch (NumberFormatException | DateTimeException error) {
            throw new IOException("macOS storage birth time is invalid", error);
        }
    }

    static String parseMachineId(String output) throws IOException {
        var matcher = PLATFORM_UUID.matcher(output);
        if (!matcher.find()) {
            throw new IOException("macOS hardware identity is unavailable");
        }
        String value = uuid(matcher.group(1));
        if (matcher.find()) {
            throw new IOException("macOS hardware identity is ambiguous");
        }
        return value;
    }

    // 【補足】UUID 形式かを検証する。すべて 0 の UUID は「取得できなかった」ことを示す値なので拒否する。
    private static String uuid(String value) throws IOException {
        if (!value.matches("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
                || "00000000-0000-0000-0000-000000000000".equals(value)) {
            throw new IOException("macOS native identity is invalid");
        }
        return value;
    }

    // 【補足】コマンドを実行して stdout を文字列で返す。
    // LC_ALL=C でロケールを固定し、出力形式が言語設定で変わらないようにする。
    // 5 秒で打ち切り、64 KiB を超える出力は拒否する。finally で必ずプロセスを終了させる。
    static String read(String... command) throws IOException {
        ProcessBuilder builder = new ProcessBuilder(command).redirectError(ProcessBuilder.Redirect.DISCARD);
        builder.environment().put("LC_ALL", "C");
        Process process = builder.start();
        try {
            process.getOutputStream().close();
            if (!process.waitFor(5, TimeUnit.SECONDS)) {
                throw new MacOsIdentityProbeTimeoutException(
                        "macOS native identity probe timed out");
            }
            if (process.exitValue() != 0) {
                throw new IOException("macOS native identity probe failed");
            }
            byte[] output = process.getInputStream().readNBytes(MAX_BYTES + 1);
            if (output.length > MAX_BYTES) {
                throw new IOException("macOS native identity exceeds its size limit");
            }
            return new String(output, StandardCharsets.UTF_8).strip();
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IOException("macOS native identity probe interrupted", error);
        } finally {
            process.destroyForcibly();
            process.getInputStream().close();
            process.getErrorStream().close();
        }
    }
}
