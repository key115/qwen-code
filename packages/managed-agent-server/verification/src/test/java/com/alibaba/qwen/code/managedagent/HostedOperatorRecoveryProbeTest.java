package com.alibaba.qwen.code.managedagent;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.test.util.ReflectionTestUtils;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.mock;

// 【補足】このファイルの役割: HostedOperatorRecoveryProbe.close()（テスト後に、ワーカーが起動した子プロセスを
// 強制終了する後片付け）が、「自分のものと確認できないプロセスは殺さず、確認できたものは確実に止める」ことを検証する。
// escaped.pid はセッションのディレクトリに書かれた「管理外に逃げたプロセス」の PID で、close() は
// /proc/<pid>/cwd がそのディレクトリと一致するかで所有を確かめる（Linux 専用なので @EnabledOnOs(LINUX)）。
// 一致しない PID を殺すと、PID 再利用で無関係なプロセスを殺す危険があるため、ここでは AssertionError で知らせる。
@EnabledOnOs(OS.LINUX)
class HostedOperatorRecoveryProbeTest {
    @TempDir
    private Path temporary;

    // 【補足】手順:
    // 1. /bin/sleep を 3 つ起動する。tracked と registered は expected ディレクトリ、unverified は different ディレクトリで動かす。
    // 2. expected/escaped.pid に unverified の PID を書き、cwd が食い違う「なりすまし」状態を作る。
    // 3. probe の内部フィールドをリフレクションで直接設定し（Spring を起動しない）、close() を呼ぶ。
    // 4. close() は cwd 不一致で AssertionError を投げるが、finally により tracked / registered は止まり、
    //    unverified は生きたままであることを確認する。
    @Test
    void cleansOwnedProcessesWhenAnEscapedPidFailsOwnershipValidation() throws Exception {
        Path expected = Files.createDirectory(temporary.resolve("expected"));
        Path different = Files.createDirectory(temporary.resolve("different"));
        List<Process> children = new ArrayList<>();
        try {
            Process tracked = start(expected, children);
            Process registered = start(expected, children);
            Process unverified = start(different, children);
            Files.writeString(expected.resolve("escaped.pid"), Long.toString(unverified.pid()));

            // Bypass Spring setup; close() and all process operations run for real.
            // Spring のセットアップを省き、close() とすべてのプロセス操作は実際に実行する。
            var probe = mock(HostedOperatorRecoveryProbe.class, CALLS_REAL_METHODS);
            ReflectionTestUtils.setField(probe, "sessions", List.of(
                    Map.of("sessionId", "cwd-mismatch", "directory", expected.toString())));
            ReflectionTestUtils.setField(probe, "processes", new LinkedHashSet<>(List.of(tracked.toHandle())));
            ReflectionTestUtils.setField(probe, "escapedProcesses", new HashMap<String, ProcessHandle>());
            ReflectionTestUtils.setField(probe, "local", new Local(
                    Map.of("worker", new Owned(new Registration(registered.toHandle())))));
            assertThat(children).allMatch(Process::isAlive);

            assertThatThrownBy(probe::close).isInstanceOf(AssertionError.class)
                    .hasMessageContaining(expected.toString()).hasMessageContaining(different.toString());
            assertThat(tracked.waitFor(60, TimeUnit.SECONDS)).as("previously tracked process stopped").isTrue();
            assertThat(registered.waitFor(60, TimeUnit.SECONDS)).as("registered worker stopped").isTrue();
            assertThat(unverified.isAlive()).as("unverified PID remains untouched").isTrue();
        } finally {
            children.forEach(Process::destroyForcibly);
            for (Process child : children) {
                assertThat(child.waitFor(60, TimeUnit.SECONDS)).as("fixture process %s stopped", child.pid()).isTrue();
            }
        }
    }

    private static Process start(Path directory, List<Process> children) throws Exception {
        Process child = new ProcessBuilder("/bin/sleep", "120").directory(directory.toFile()).start();
        children.add(child);
        return child;
    }

    // 【補足】本物の内部型の代わりに使う最小の record。close() は ReflectionTestUtils でフィールド名
    // （owned / registration / process）を辿るだけなので、同じ形をしていれば本物でなくてよい。
    private record Registration(ProcessHandle process) { }

    private record Owned(Registration registration) { }

    private record Local(Map<String, Owned> owned) { }
}
