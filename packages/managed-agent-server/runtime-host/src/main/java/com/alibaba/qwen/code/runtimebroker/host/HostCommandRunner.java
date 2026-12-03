package com.alibaba.qwen.code.runtimebroker.host;

import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;

import java.io.IOException;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

// 【補足】このファイルの役割: ホスト上で外部コマンド（ssh や node など）を 1 回実行し、
// 終了コードと標準出力（stdout）を受け取るための小さなユーティリティ。
// - 主な呼び出し元: runtime-host の WorkspaceFileProcess.java（ファイル操作用 Node プロセスの起動・能力確認）、
//   runtime-ssh の SshConnectionManager.java（ssh コマンドの実行）。
// - 失敗はすべて HTTP 503 相当の RuntimeBrokerException（ssh_runtime_unavailable、再試行可能）に変換する。
public final class HostCommandRunner {
    // 【補足】読み取る stdout の上限（64 KiB）。上限 + 1 バイトまで読むので、
    // 呼び出し側は長さが上限を超えたかどうかで「出力が大きすぎる」ことを判定できる。
    private static final int RECORD_LIMIT = 64 * 1024;

    private HostCommandRunner() {
    }

    // 【補足】command を起動し、input を標準入力に書き込み、timeout 以内の終了を待つ。
    // 手順:
    //   1. stderr は常に捨てる。input が空のときは stdout も捨てる（読む必要がないため）。
    //   2. stdout の読み取りと stdin への書き込みを、それぞれ仮想スレッド（Java 21 の Virtual Thread）で並行実行する。
    //      同じスレッドで順番に行うと、パイプのバッファが埋まったときに子プロセスと互いに待ち合って
    //      デッドロックする恐れがあるため。
    //   3. timeout を過ぎても終わらなければ失敗扱い。finally で必ずプロセスを強制終了し、残留を防ぐ。
    // 割り込み（InterruptedException）を受けたら割り込みフラグを立て直してから例外に変換する（Java の定石）。
    public static Result run(List<String> command, byte[] input, Duration timeout) {
        Process process = null;
        try {
            ProcessBuilder builder = new ProcessBuilder(command).redirectError(ProcessBuilder.Redirect.DISCARD);
            if (input.length == 0) {
                builder.redirectOutput(ProcessBuilder.Redirect.DISCARD);
            }
            process = builder.start();
            Process started = process;
            CompletableFuture<byte[]> output = input.length == 0 ? CompletableFuture.completedFuture(new byte[0])
                    : CompletableFuture.supplyAsync(() -> {
                        try {
                            return started.getInputStream().readNBytes(RECORD_LIMIT + 1);
                        } catch (IOException failure) {
                            throw unavailable(failure);
                        }
                    }, task -> Thread.ofVirtual().start(task));
            CompletableFuture<Void> writer = CompletableFuture.runAsync(() -> {
                try (var stdin = started.getOutputStream()) {
                    stdin.write(input);
                } catch (IOException failure) {
                    throw unavailable(failure);
                }
            }, task -> Thread.ofVirtual().start(task));
            if (!process.waitFor(timeout.toMillis(), TimeUnit.MILLISECONDS)) {
                throw unavailable(null);
            }
            writer.get(1, TimeUnit.SECONDS);
            return new Result(process.exitValue(), output.get(1, TimeUnit.SECONDS));
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            throw unavailable(failure);
        } catch (Exception failure) {
            throw unavailable(failure);
        } finally {
            if (process != null && process.isAlive()) {
                process.destroyForcibly();
            }
        }
    }

    private static RuntimeBrokerException unavailable(Throwable failure) {
        return new RuntimeBrokerException(503, "ssh_runtime_unavailable", "SSH Runtime connection is unavailable.",
                true, failure);
    }

    // 【補足】実行結果。配列は可変なので、コンストラクターと getter の両方で clone() し、
    // 外部から中身を書き換えられないようにしている（防御的コピー）。
    public record Result(int exitCode, byte[] stdout) {
        public Result {
            stdout = stdout.clone();
        }

        @Override
        public byte[] stdout() {
            return stdout.clone();
        }
    }
}
