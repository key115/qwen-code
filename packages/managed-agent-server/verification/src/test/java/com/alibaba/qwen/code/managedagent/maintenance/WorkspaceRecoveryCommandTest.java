package com.alibaba.qwen.code.managedagent.maintenance;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Instant;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: WorkspaceRecoveryCommand（server モジュールのオフライン保守用コマンド。
// 運用者が手動でワークスペースのランタイムを復旧するときに使う）の readEvidence() を検証する。
// readEvidence() は「運用者が書き込み元を止め、再起動も無効化したことを確認した」という宣誓 JSON
// （証跡ファイル, operator evidence）を読み込む関数で、この証跡を条件にランタイムの所有権を
// 強制的に移す。偽造・取り違え・古い証跡で危険な復旧が走らないよう、条件を厳しく限定している。
class WorkspaceRecoveryCommandTest {
    // 【補足】@TempDir は JUnit 5 がテストごとに作る一時ディレクトリ。ここを「ランタイムの状態ディレクトリ」
    // と見なし、証跡ファイルはこの直下に置かなければならない。
    @TempDir
    Path directory;

    @Test
    void acceptsOnlyTheExactPrivateOperatorStatement() throws Exception {
        String recoveryId = UUID.randomUUID().toString();
        Path evidence = directory.resolve("evidence.json");
        Instant verifiedAt = Instant.now().minusSeconds(60);
        String valid = """
                {"version":1,"recoveryId":"%s","verifiedAt":"%s",\
                "method":"host inspection","actions":"Stopped all writers and disabled restarts",\
                "restartPrevention":true}
                """.formatted(recoveryId, verifiedAt);
        Files.writeString(evidence, valid);
        Files.setPosixFilePermissions(evidence,
                PosixFilePermissions.fromString("rw-------"));
        ObjectMapper mapper = new ObjectMapper();
        // 【補足】preparedAt は復旧操作を準備した時刻。証跡の verifiedAt はそれ以降、かつ現在時刻 +5 分以内
        // でなければならない（準備前の古い確認結果を流用させないため）。
        Instant preparedAt = verifiedAt.minusSeconds(60);
        // 【補足】以下、正常系 1 件の後に「1 項目だけ壊した証跡」を順に与え、すべて拒否されることを確認する:
        // 1. verifiedAt が preparedAt より前 / recoveryId が別の復旧のもの
        // 2. version が文字列 "1" / int に収まらない巨大値
        // 3. restartPrevention=false（再起動防止をしていない）/ verifiedAt が 6 分先の未来
        // 4. 8 KiB 超のファイル / UTF-8 でない（UTF-16）/ method が文字列でない
        // 5. パーミッションが rw-r--r--（他ユーザーが読める）/ シンボリックリンク経由 / 状態ディレクトリ外のファイル
        assertThat(WorkspaceRecoveryCommand.readEvidence(directory, evidence,
                recoveryId, preparedAt, mapper)).isEqualTo(valid.getBytes(StandardCharsets.UTF_8));
        assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, evidence,
                recoveryId, verifiedAt.plusSeconds(60), mapper))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, evidence,
                UUID.randomUUID().toString(), preparedAt, mapper)).isInstanceOf(IllegalArgumentException.class);

        Files.writeString(evidence, valid.replace("\"version\":1", "\"version\":\"1\""));
        assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, evidence,
                recoveryId, preparedAt, mapper)).isInstanceOf(IllegalArgumentException.class);
        Files.writeString(evidence, valid.replace("\"version\":1", "\"version\":4294967297"));
        assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, evidence,
                recoveryId, preparedAt, mapper)).isInstanceOf(IllegalArgumentException.class);
        Files.writeString(evidence, valid.replace("\"restartPrevention\":true", "\"restartPrevention\":false"));
        assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, evidence,
                recoveryId, preparedAt, mapper)).isInstanceOf(IllegalArgumentException.class);
        Files.writeString(evidence, valid.replace(verifiedAt.toString(),
                Instant.now().plusSeconds(360).toString()));
        assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, evidence,
                recoveryId, preparedAt, mapper)).isInstanceOf(IllegalArgumentException.class);
        Files.writeString(evidence, valid.replace("Stopped all writers and disabled restarts", "x".repeat(8192)));
        assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, evidence,
                recoveryId, preparedAt, mapper)).hasMessageContaining("8 KiB");
        Files.write(evidence, valid.getBytes(StandardCharsets.UTF_16));
        assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, evidence,
                recoveryId, preparedAt, mapper)).hasMessageContaining("UTF-8");
        Files.writeString(evidence, valid.replace("\"method\":\"host inspection\"", "\"method\":123"));
        assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, evidence,
                recoveryId, preparedAt, mapper)).isInstanceOf(IllegalArgumentException.class);
        Files.writeString(evidence, valid);
        Files.setPosixFilePermissions(evidence,
                PosixFilePermissions.fromString("rw-r--r--"));
        assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, evidence,
                recoveryId, preparedAt, mapper)).isInstanceOf(IllegalArgumentException.class);
        Files.setPosixFilePermissions(evidence,
                PosixFilePermissions.fromString("rw-------"));
        Path link = directory.resolve("evidence-link.json");
        Files.createSymbolicLink(link, evidence);
        assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, link,
                recoveryId, preparedAt, mapper)).isInstanceOf(IllegalArgumentException.class);
        Path outside = Files.createTempFile("operator-evidence", ".json");
        try {
            Files.writeString(outside, valid);
            Files.setPosixFilePermissions(outside,
                    PosixFilePermissions.fromString("rw-------"));
            assertThatThrownBy(() -> WorkspaceRecoveryCommand.readEvidence(directory, outside,
                    recoveryId, preparedAt, mapper)).isInstanceOf(IllegalArgumentException.class);
        } finally {
            Files.deleteIfExists(outside);
        }
    }
}
