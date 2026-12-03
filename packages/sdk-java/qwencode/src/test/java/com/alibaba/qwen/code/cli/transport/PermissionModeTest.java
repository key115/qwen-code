package com.alibaba.qwen.code.cli.transport;

import static org.junit.jupiter.api.Assertions.assertEquals;

import com.alibaba.fastjson2.JSON;
import com.alibaba.qwen.code.cli.protocol.data.PermissionMode;
import com.alibaba.qwen.code.daemon.DaemonApprovalMode;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.stream.Collectors;
import org.junit.jupiter.api.Test;

// 【補足】このファイルの役割: Java SDK の権限モード（PermissionMode / DaemonApprovalMode）が、
// TypeScript 側 CLI（packages/core）と同じ文字列値を使っているかを検証するテスト。
// 権限モードは「ツール実行前にユーザー承認を求めるか」を決める設定で、CLI プロセスへ渡す
// 引数やデーモン（qwen serve）への HTTP リクエストに文字列として載る。値が 1 文字でもずれると
// CLI 側で未知のモードとして拒否されるため、ここで契約（contract）を固定している。
public class PermissionModeTest {

    // 【補足】各 enum 定数の getValue() が CLI に送る文字列（"default", "plan", "auto-edit", "auto", "yolo"）
    // と一致することを個別に確認する。enum の名前（AUTO_EDIT）と送信値（auto-edit）が異なる点に注意。
    @Test
    public void shouldBeReturnQwenPermissionModeValue() {
        assertEquals("default", PermissionMode.DEFAULT.getValue());
        assertEquals("plan", PermissionMode.PLAN.getValue());
        assertEquals("auto-edit", PermissionMode.AUTO_EDIT.getValue());
        assertEquals("auto", PermissionMode.AUTO.getValue());
        assertEquals("yolo", PermissionMode.YOLO.getValue());
    }

    // 【補足】TypeScript 側の正本 packages/core/src/config/approval-modes.json（モード名の JSON 配列）を
    // 読み込み、CLI 用 PermissionMode と デーモン用 DaemonApprovalMode の値集合が完全一致するかを検証する。
    // TS 側にモードが追加・削除されたのに Java SDK が追従していない場合、このテストが失敗して気付ける。
    @Test
    public void permissionModesMatchCoreContract() throws IOException {
        Set<String> expected = readCoreContract();
        Set<String> cliModes = Arrays.stream(PermissionMode.values())
                .map(PermissionMode::getValue)
                .collect(Collectors.toSet());
        Set<String> daemonModes = Arrays.stream(DaemonApprovalMode.values())
                .map(DaemonApprovalMode::getWireValue)
                .collect(Collectors.toSet());

        assertEquals(expected, cliModes);
        assertEquals(expected, daemonModes);
    }

    // 【補足】テスト実行時のカレントディレクトリ（Maven なら packages/sdk-java/qwencode 等）から
    // 親ディレクトリを 1 つずつ遡り、リポジトリルート配下の approval-modes.json を探す。
    // 実行場所に依存せずモノレポ内の TS 側ファイルを見つけるための工夫。見つからなければ IOException。
    private static Set<String> readCoreContract() throws IOException {
        Path directory = Path.of("").toAbsolutePath();
        while (directory != null) {
            Path contract = directory.resolve(
                    "packages/core/src/config/approval-modes.json");
            if (Files.exists(contract)) {
                return new HashSet<>(JSON.parseArray(
                        Files.readString(contract), String.class));
            }
            directory = directory.getParent();
        }
        throw new IOException("Cannot find approval-modes.json");
    }

}
