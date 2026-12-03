package com.alibaba.qwen.code.managedagent;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;

import static org.assertj.core.api.Assertions.assertThat;

// The one zombie-aware liveness judgment the Hosted ITs and probes share.
// #15049: waits poll rather than go through onExit(), whose future completes
// on the common ForkJoinPool — in the fork every Hosted*IT class shares, a
// busy pool can time it out for a process that is already gone.
// Hosted の統合テストと検査で共有する、ゾンビプロセスを考慮した生存判定（#15049）。
// 待機にはポーリングを使う。onExit() の Future は共通の ForkJoinPool で完了するため、全 Hosted*IT
// クラスが共有するフォークでプールが繁忙だと、プロセスが消えていてもタイムアウトし得る。
// 【補足】このファイルの役割: テスト中に起動した子プロセス（Node の Runtime やワーカーなど）が本当に止まったかを
// 判定・待機するユーティリティ。HostedOperatorRecoveryProbe、HostedProcessCrashIT などから使われる。
// Java の ProcessHandle.isAlive() は、終了したが親に回収（reap）されていないゾンビ（Linux の状態 'Z'）も
// 「生きている」と返す。コンテナ内では PID 1 がゾンビを回収しないことがあり、isAlive() だけで待つと
// 永遠に終わらない。そこで /proc/<pid>/stat の状態文字を読み、ゾンビを停止済みとみなす。
final class HostedProcessLiveness {
    private static final Path PROC = Path.of("/proc");

    private HostedProcessLiveness() {
    }

    // 【補足】process が停止するまで 20ms 間隔でポーリングし、timeout を過ぎたら AssertionError で失敗させる。
    // 失敗メッセージには what（呼び出し側が付けるラベル）と、PID・親 PID・状態・コマンドラインを含める。
    static void awaitStopped(ProcessHandle process, Duration timeout, String what) throws InterruptedException {
        long deadline = System.nanoTime() + timeout.toNanos();
        while (running(process)) {
            assertThat(System.nanoTime()).as(() -> what + ": " + describe(process)).isLessThan(deadline);
            Thread.sleep(20);
        }
    }

    // A zombie counts as stopped: once its whole thread group has exited it
    // holds no descriptors (the Node runtime producers leave through
    // exit_group()), and a container runner's PID 1 may never reap it.
    // Without procfs, liveness is all there is to go on. A stat read that
    // fails while the process lives surfaces rather than reading as stopped.
    // ゾンビは停止済みとして扱う。スレッドグループ全体が終了すればファイル記述子は保持されず、Node
    // Runtime の生成側は exit_group() で終了する。コンテナ内の PID 1 が回収しない場合もある。procfs
    // がなければ通常の生存判定だけに従う。プロセスが生存しているのに stat の読み取りが失敗した場合は
    // エラーを伝える。
    static boolean running(ProcessHandle process) {
        return running(process, PROC);
    }

    // The procfs root is a parameter so the unit test can drive the
    // no-procfs and unreadable-stat branches on any host.
    // procfs のルートを引数にして、どのホストでも procfs がない場合と stat が読めない場合の分岐を
    // 単体テストできるようにする。
    static boolean running(ProcessHandle process, Path proc) {
        if (!process.isAlive()) {
            return false;
        }
        if (!Files.isDirectory(proc)) {
            return true;
        }
        try {
            return statRunning(process, proc.resolve(Long.toString(process.pid())).resolve("stat"));
        } catch (IOException unreadable) {
            throw new UncheckedIOException(unreadable);
        }
    }

    // 【補足】/proc/<pid>/stat は「pid (comm) state ...」の形式。comm（コマンド名）には ')' や空白が含まれうるため、
    // 最後の ')' を探し、その 2 文字後（") " の直後）を状態文字として読む。'Z'（ゾンビ）以外なら実行中とみなす。
    static boolean statRunning(ProcessHandle process, Path stat) throws IOException {
        try {
            String value = Files.readString(stat);
            return value.charAt(value.lastIndexOf(')') + 2) != 'Z';
        } catch (IOException error) {
            // A reaped process fails the read (ENOENT, or ESRCH from an already-dead
            // entry); re-check liveness so unrelated I/O failures still propagate.
            // 回収済みプロセスの読み取りは ENOENT またはすでに終了したエントリーに対する ESRCH
            // で失敗する。生存を再確認し、無関係な入出力エラーはそのまま伝える。
            if (!process.isAlive()) {
                return false;
            }
            throw error;
        }
    }

    private static String describe(ProcessHandle process) {
        String state = "?";
        try {
            String stat = Files.readString(stat(process));
            int name = stat.lastIndexOf(')');
            if (name >= 0 && name + 2 < stat.length()) {
                state = String.valueOf(stat.charAt(name + 2));
            }
        } catch (IOException unavailable) {
            // Reaped since the last poll, or no procfs; the rest still names it.
            // 前回のポーリング後に回収されたか、procfs がない。残りの処理では引き続き対象を識別する。
        }
        return process.pid() + " (parent " + process.parent().map(parent -> Long.toString(parent.pid())).orElse("?")
                + ", state " + state + "): " + process.info().commandLine().orElse("?");
    }

    private static Path stat(ProcessHandle process) {
        return PROC.resolve(Long.toString(process.pid())).resolve("stat");
    }
}
