package com.alibaba.qwen.code.runtimebroker.provisioning;

import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader;
import com.alibaba.qwen.code.managedagent.contracts.workspace.StorageIdentityReader.Identity;
import com.alibaba.qwen.code.runtimebroker.host.MacOsHostIdentity;
import org.apache.commons.codec.digest.HmacAlgorithms;
import org.apache.commons.codec.digest.HmacUtils;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.security.GeneralSecurityException;
import java.time.DateTimeException;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.format.DateTimeFormatter;
import java.time.format.ResolverStyle;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.TimeUnit;
// 【補足】このファイルの役割: ワークスペースのルートディレクトリが「登録時と同じ実体か」を判定するための
// 識別情報（Identity: パス・ホスト ID・デバイス・inode・作成時刻）を、OS のファイル属性から読み取る。
// 同じパスでも、ディレクトリを削除して作り直したり別ディスクをマウントしたりすると inode や作成時刻が
// 変わるので、これを比較することで「別物へのすり替え」を検出できる。
// 対応 OS は Linux と macOS のみ。生成元: server/.../config/ManagedAgentConfiguration と
// maintenance/ 配下の各保守コマンド（WorkspaceRecoveryMain など）。
public final class NativeStorageIdentityReader implements StorageIdentityReader {
    // 【補足】GNU stat の %w（作成時刻）出力形式。STRICT で曖昧な日付を受け付けない。
    private static final DateTimeFormatter LINUX_BIRTH_TIME_FORMAT = DateTimeFormatter
            .ofPattern("uuuu-MM-dd HH:mm:ss.SSSSSSSSS xx", Locale.ROOT)
            .withResolverStyle(ResolverStyle.STRICT);
    // 【補足】read() は現行の安定形式（macOS ではデバイス番号の代わりにボリューム UUID を使う）。
    // readLegacy() は旧形式（デバイス番号をそのまま使う。macOS では再起動等で変わりうる）。
    public Identity read(Path root) throws IOException {
        return read(root, true);
    }

    @Override
    public Identity readLegacy(Path root) throws IOException {
        return read(root, false);
    }

    // 【補足】識別情報を読む手順:
    //   1. ルートが絶対パスかつ正規化済みの実ディレクトリであること（シンボリックリンク経由でない）
    //   2. dev / inode を符号なし整数の文字列にし、作成時刻（birth time）を OS ごとの方法で確認
    //   3. ホスト ID = HMAC-SHA256(キー=machine-id, 固定文字列)。machine-id そのものを保存・送信しないよう
    //      ハッシュ化する（同じマシンかどうかの比較だけできればよい）
    //   4. 読み取りの途中で属性が変わっていないか、もう一度読み直して比較（mtime は除外）
    private Identity read(Path root, boolean stable) throws IOException {
        String os = System.getProperty("os.name");
        if (!List.of("Linux", "Mac OS X").contains(os)) {
            throw new IOException("Unsupported mount identity provider");
        }
        Map<String, Object> attributes = Files.readAttributes(root,
                "unix:isDirectory,dev,ino,creationTime,lastModifiedTime", LinkOption.NOFOLLOW_LINKS);
        if (!Boolean.TRUE.equals(attributes.get("isDirectory")) || !root.isAbsolute()
                || !root.equals(root.toRealPath())) {
            throw new IOException("Workspace root is not canonical");
        }
        String device = Long.toUnsignedString(((Number) attributes.get("dev")).longValue());
        String inode = Long.toUnsignedString(((Number) attributes.get("ino")).longValue());
        String birthTime = "Mac OS X".equals(os) ? MacOsHostIdentity.birthTime(root, device, inode)
                : linuxBirthTime(root, device, inode, (FileTime) attributes.get("creationTime"),
                        (FileTime) attributes.get("lastModifiedTime"));
        String machineId = "Mac OS X".equals(os) ? MacOsHostIdentity.machineId()
                : Files.readString(Path.of("/etc/machine-id")).strip();
        if (machineId.isEmpty() || machineId.length() > 256) {
            throw new IOException("Host identity is unavailable");
        }
        String host;
        try {
            host = new HmacUtils(HmacAlgorithms.HMAC_SHA_256,
                    machineId.getBytes(StandardCharsets.UTF_8)).hmacHex(
                            "Qwen-Code/verified-workspace/v2".getBytes(StandardCharsets.UTF_8));
        } catch (IllegalArgumentException error) {
            if (error.getCause() instanceof GeneralSecurityException cause) {
                throw new IOException("Host identity is unavailable", cause);
            }
            throw error;
        }
        String persistentDevice = stable && "Mac OS X".equals(os) ? MacOsHostIdentity.volumeUuid(root) : device;
        // mtime is the directory's content clock, not its identity: a child-entry
        // write during the probe must not fail verification. linuxBirthTime still
        // consumes the snapshot's lastModifiedTime above.
        //
        // 日本語
        // mtime はディレクトリ内容の更新時刻であって識別情報ではない。
        // 確認中に子エントリが更新されても検証を失敗させない。linuxBirthTime は
        // 上のスナップショットの lastModifiedTime を引き続き使用する。
        Map<String, Object> identityAttributes = new HashMap<>(attributes);
        identityAttributes.remove("lastModifiedTime");
        if (!identityAttributes.equals(Files.readAttributes(root,
                "unix:isDirectory,dev,ino,creationTime", LinkOption.NOFOLLOW_LINKS))) {
            throw new IOException("Workspace storage identity changed during its probe");
        }
        return new Identity(root.toString(), host, persistentDevice, inode, birthTime);
    }

    // 【補足】Linux で作成時刻を確定する。JDK の creationTime は、OS が作成時刻を返さないとき mtime
    // などで代用されるため、そのまま信用できない。creationTime と mtime が異なり正の値なら JDK の値を
    // 使い（verifiedBirthTime）、一致してしまう場合だけ /usr/bin/stat で OS から直接作成時刻を読み、
    // デバイス・inode も一致することを確認する（verifiedNativeBirthTime）。
    // stat は LC_ALL=C・TZ=UTC で出力形式を固定し、5 秒で打ち切り、出力は 256 バイトまでに制限する。
    private static String linuxBirthTime(Path root, String device, String inode,
            FileTime creation, FileTime modified) throws IOException {
        if (!creation.equals(modified) || creation.compareTo(FileTime.fromMillis(0)) <= 0) {
            return verifiedBirthTime(creation, modified);
        }
        // A marker write can share the birth clock tick. Confirm the exact root,
        // rather than treating the JDK's possible mtime fallback as birth evidence.
        //
        // 日本語
        // マーカーの書き込みと生成時刻が時計の同じ刻みに入ることがある。JDK が代替値と
        // して返し得る mtime を生成時刻の証拠にせず、対象のルートそのものを確認する。
        ProcessBuilder builder = new ProcessBuilder("/usr/bin/stat", "-c", "%d|%i|%w", "--", root.toString())
                .redirectError(ProcessBuilder.Redirect.DISCARD);
        builder.environment().put("LC_ALL", "C");
        builder.environment().put("TZ", "UTC");
        Process process = builder.start();
        try {
            process.getOutputStream().close();
            if (!process.waitFor(5, TimeUnit.SECONDS) || process.exitValue() != 0) {
                throw new IOException("Workspace birth time probe failed");
            }
            byte[] output = process.getInputStream().readNBytes(257);
            if (output.length > 256) {
                throw new IOException("Workspace birth time probe exceeds its size limit");
            }
            return verifiedNativeBirthTime(new String(output, StandardCharsets.UTF_8).strip(),
                    device, inode, creation);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IOException("Workspace birth time probe interrupted", error);
        } finally {
            process.destroyForcibly();
            process.getInputStream().close();
            process.getErrorStream().close();
        }
    }

    // 【補足】stat の出力 "<dev>|<inode>|<作成時刻>" を検証し、作成時刻を ISO-8601 文字列で返す。
    // dev・inode が JDK で読んだ値と一致し、作成時刻がエポックより後で JDK の値とも一致することを要求する。
    public static String verifiedNativeBirthTime(String output, String device, String inode,
            FileTime creation) throws IOException {
        String[] fields = output.split("\\|", -1);
        if (fields.length != 3 || !device.equals(fields[0]) || !inode.equals(fields[1])) {
            throw new IOException("Workspace storage identity changed or is unavailable");
        }
        try {
            Instant birth = OffsetDateTime.parse(fields[2], LINUX_BIRTH_TIME_FORMAT).toInstant();
            if (!birth.isAfter(Instant.EPOCH) || !birth.equals(creation.toInstant())) {
                throw new IOException("Workspace birth time is unavailable or ambiguous");
            }
            return creation.toInstant().toString();
        } catch (DateTimeException error) {
            throw new IOException("Workspace native birth time is invalid", error);
        }
    }

    public static String verifiedBirthTime(FileTime creation, FileTime modified) throws IOException {
        // OpenJDK 21 substitutes mtime or epoch when Linux does not provide birth time.
        //
        // 日本語
        // Linux が生成時刻を提供しない場合、OpenJDK 21 は mtime またはエポックを代わりに返す。
        if (creation.compareTo(FileTime.fromMillis(0)) <= 0 || creation.equals(modified)) {
            throw new IOException("Workspace birth time is unavailable or ambiguous");
        }
        return creation.toInstant().toString();
    }
}
