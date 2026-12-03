package com.alibaba.qwen.code.runtimebroker.host;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.FileTime;
import java.time.Duration;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.times;

// 【補足】このファイルの役割: WorkspaceFileProcess（host パッケージ）の単体テスト。
// WorkspaceFileProcess は Java 側の Broker が、ローカルの Qwen Code CLI（node <entry>）を子プロセスとして起動し、
// Workspace のファイル読み取り（read）やアップロード（upload）を JSON の標準入出力でやり取りするクラス。
// 処理の流れ:
// 1. まず `node <entry> --help` を実行し、JSON のハンドシェイク（protocolVersion と capabilities）を確認する
//    （古い CLI は人間向けのヘルプ文字列を返すので「未対応」と判断できる）
// 2. 対応していれば `node <entry> managed-runtime-bootstrap [--workspace-file-upload]` に要求 JSON を stdin で渡す
// 3. stdout の {protocolVersion:1, ok:true, result:{...}} から result を取り出す
// テストでは本物の CLI の代わりに、テキストブロック（"""..."""）で書いた小さな .mjs スクリプトを一時ディレクトリに作り、
// それを node で実行して CLI の振る舞いを模擬する。ファイル "unexpected" 等を書かせて「実行されたか」を判定している。
class WorkspaceFileProcessTest {
    // 【補足】JUnit がテストごとに用意して後で削除する一時ディレクトリ。
    @TempDir
    Path temp;

    // 【補足】ハンドシェイクが不正な CLI に対して、本処理を一度も実行せずに "workspace_files_unsupported" で拒否することを確認する。
    // 1 つ目: --help が人間向け文字列 "Usage: qwen" を返す旧 CLI。本処理側で書くはずの "unexpected" ファイルが作られないこと。
    // 2 つ目: ハンドシェイクは正しいが、本処理の出力が JSON でない CLI（read なので「未対応」扱いになる）。
    @Test
    void refusesLegacyHelpWithoutEverExecutingTheRequestedOperation() throws Exception {
        Path entry = temp.resolve("legacy.mjs");
        Files.writeString(entry, """
                import fs from 'node:fs';
                if (process.argv.includes('--help')) console.log('Usage: qwen');
                else { fs.writeFileSync(new URL('./unexpected', import.meta.url), 'executed'); console.log('{}'); }
                """);
        assertThatThrownBy(() -> WorkspaceFileProcess.read(System.getProperty("node.executable", "node"),
                entry.toString(), Map.of("files", Map.of("operation", "read"))))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        assertThat(temp.resolve("unexpected")).doesNotExist();
        Files.writeString(entry, """
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1}}));
                else { for await (const bytes of process.stdin) {} console.log('not json'); }
                """);
        assertThatThrownBy(() -> WorkspaceFileProcess.read(System.getProperty("node.executable", "node"),
                entry.toString(), Map.of("files", Map.of("operation", "read"))))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
    }

    // 【補足】正しいハンドシェイクの後、要求 JSON が stdin でそのまま CLI に届き、応答の result が返ることを確認する。
    // ファイル名にスペースとシングルクォート（"new ' cli.mjs"）を含め、シェルを介さず引数として安全に渡せることも確かめている。
    // 最後に一時ディレクトリのファイル数が 1（スクリプト自身のみ）であることで、余計なファイルを作らないことを確認する。
    @Test
    void acceptsOnlyTheVersionedHandshakeBeforeSendingJsonOnStdin() throws Exception {
        Path entry = temp.resolve("new ' cli.mjs");
        Files.writeString(entry, """
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1}}));
                else {
                  let input=''; for await (const bytes of process.stdin) input+=bytes;
                  const request=JSON.parse(input);
                  console.log(JSON.stringify({protocolVersion:1,ok:true,result:{files:request.files}}));
                }
                """);
        var files = Map.of("protocolVersion", 1, "operation", "query", "directory", ".");
        var result = WorkspaceFileProcess.read(System.getProperty("node.executable", "node"), entry.toString(), Map.of("files", files));
        assertThat(result.get("files")).isEqualTo(JsonCodec.parseObject(JsonCodec.encode(files), "files"));
        try (var entries = Files.list(temp)) {
            assertThat(entries).hasSize(1);
        }
    }

    // 【補足】アップロードには read とは別の能力（capability）"workspaceFileUpload" が必要なことを確認する。
    // 1. workspaceFiles だけを宣言する CLI では upload を「未対応」で拒否し、本処理は実行されない
    // 2. workspaceFileUpload も宣言する CLI では、--workspace-file-upload フラグ付きで起動され（無ければ exit 8 で失敗する作り）、
    //    約 100KB の要求 JSON 全体が stdin で届く（受信バイト数が送信した JSON の長さと一致する）
    @Test
    void uploadRequiresIndependentCapabilityAndUsesItsBoundedIngressFlag() throws Exception {
        Path entry = temp.resolve("upload.mjs");
        Files.writeString(entry, """
                import fs from 'node:fs';
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1}}));
                else { fs.writeFileSync(new URL('./unexpected', import.meta.url), 'executed'); }
                """);
        var request = Map.<String, Object>of("files", Map.of("operation", "upload", "data", "a".repeat(100000)));
        assertThatThrownBy(() -> WorkspaceFileProcess.upload(System.getProperty("node.executable", "node"), entry.toString(), request))
                .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        assertThat(temp.resolve("unexpected")).doesNotExist();
        Files.writeString(entry, """
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1,workspaceFileUpload:1}}));
                else {
                  if (!process.argv.includes('--workspace-file-upload')) process.exit(8);
                  let input=''; for await (const bytes of process.stdin) input+=bytes;
                  console.log(JSON.stringify({protocolVersion:1,ok:true,result:{received:input.length}}));
                }
                """);
        assertThat(((Number) WorkspaceFileProcess.upload(System.getProperty("node.executable", "node"), entry.toString(), request).get("received")).intValue())
                .isEqualTo(JsonCodec.encode(request).length);
    }

    // 【補足】アップロード本処理を起動した「後」に出力が不正（JSON でない／終了コード非 0／result が無い）だった場合、
    // 「未対応」ではなく「結果不明」の "workspace_upload_pending"（HTTP 503）になることを確認する。
    // 本処理は既に副作用（ここでは "invoked" ファイルの書き込み）を起こしている可能性があるため、
    // 「未対応だった＝何も起きていない」と扱ってストレージを解放してしまうと、実際の書き込みと記録が食い違う。
    @Test
    void outputFailuresAfterUploadInvocationAreUnknownAndCannotReleaseStorageAsUnsupported() throws Exception {
        Path entry = temp.resolve("unknown.mjs");
        for (String output : List.of("console.log('not json')", "process.exit(7)", "console.log('{}')")) {
            Files.writeString(entry, """
                    import fs from 'node:fs';
                    if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFileUpload:1}}));
                    else {
                      for await (const bytes of process.stdin) {}
                      fs.writeFileSync(new URL('./invoked', import.meta.url), 'effect');
                    """ + output + "\n}\n");
            assertThatThrownBy(() -> WorkspaceFileProcess.upload(System.getProperty("node.executable", "node"),
                    entry.toString(), Map.of("files", Map.of("operation", "upload"))))
                    .isInstanceOfSatisfying(RuntimeBrokerException.class, error -> {
                        assertThat(error.getCode()).isEqualTo("workspace_upload_pending");
                        assertThat(error.getStatusCode()).isEqualTo(503);
                    });
            assertThat(temp.resolve("invoked")).hasContent("effect");
        }
    }

    // 【補足】子プロセスが stdin を一切読まない場合でも、HostCommandRunner の期限（150ms）で確実に打ち切られることを確認する。
    // 1MiB の入力はパイプのバッファより大きいため、書き込み側がブロックしてデッドラインが効かない実装だとハングする。
    // 5 秒未満で例外になれば、書き込み待ちも期限の対象になっていると判断できる。
    @Test
    void commandDeadlineAlsoBoundsAChildThatNeverReadsTheUploadPipe() {
        long start = System.nanoTime();
        assertThatThrownBy(() -> HostCommandRunner.run(List.of(System.getProperty("node.executable", "node"),
                "-e", "process.stdin.pause(); setTimeout(() => {}, 60000)"), new byte[1024 * 1024], Duration.ofMillis(150)))
                .isInstanceOf(RuntimeBrokerException.class);
        assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofSeconds(5));
    }

    // 【補足】ハンドシェイク（--help）の成功結果はキャッシュ（WorkspaceFileProcess.cachedCapability）され、
    // read 1 回＋upload 2 回でも --help は 1 回だけ（"probes" が "p"）、本処理は毎回実行される（"operations" が "ooo"）ことを確認する。
    // nodePath() で node の絶対パスを使うのは、キャッシュのキーが node と entry のファイル識別情報だから（相対名だと毎回解決し直す）。
    @Test
    void reusesSuccessfulHelpAcrossReadsAndUploadsButStillRunsEachOperation() throws Exception {
        Path entry = temp.resolve("cached.mjs");
        Files.writeString(entry, """
                import fs from 'node:fs';
                if (process.argv.includes('--help')) {
                  fs.appendFileSync(new URL('./probes', import.meta.url), 'p');
                  console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1,workspaceFileUpload:1}}));
                } else {
                  for await (const bytes of process.stdin) {}
                  fs.appendFileSync(new URL('./operations', import.meta.url), 'o');
                  console.log(JSON.stringify({protocolVersion:1,ok:true,result:{}}));
                }
                """);
        String node = nodePath();
        WorkspaceFileProcess.read(node, entry.toString(), Map.of());
        WorkspaceFileProcess.upload(node, entry.toString(), Map.of());
        WorkspaceFileProcess.upload(node, entry.toString(), Map.of());
        assertThat(temp.resolve("probes")).hasContent("p");
        assertThat(temp.resolve("operations")).hasContent("ooo");
    }

    // 【補足】キャッシュの無効化と、能力の推測をしないことを確認する。
    // 1. read だけ対応の CLI で read 成功 → キャッシュされても upload は「未対応」（read 対応から upload 対応を推測しない）
    // 2. 同じパスのファイルを、更新時刻（mtime）まで同じにした旧 CLI に差し替える（Files.move で置換＝別ファイル）
    // 3. 再度 read すると、ファイル識別情報（inode 等）の違いでキャッシュが無効になり、再ハンドシェイクで「未対応」になる
    //    （mtime だけで比較していたら古いキャッシュを使い、旧 CLI の本処理を実行してしまう）
    @Test
    void invalidatesReplacedCliAndDoesNotInferUploadSupportFromReadSupport() throws Exception {
        Path entry = temp.resolve("replace.mjs");
        Files.writeString(entry, """
                if (process.argv.includes('--help')) console.log(JSON.stringify({protocolVersion:1,capabilities:{workspaceFiles:1}}));
                else { for await (const bytes of process.stdin) {} console.log(JSON.stringify({protocolVersion:1,ok:true,result:{}})); }
                """);
        String node = nodePath();
        WorkspaceFileProcess.read(node, entry.toString(), Map.of());
        assertThatThrownBy(() -> WorkspaceFileProcess.upload(node, entry.toString(), Map.of()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        FileTime modified = Files.getLastModifiedTime(entry);
        Path replacement = temp.resolve("replacement.mjs");
        Files.writeString(replacement, """
                import fs from 'node:fs';
                if (process.argv.includes('--help')) console.log('legacy help');
                else fs.writeFileSync(new URL('./unexpected', import.meta.url), 'executed');
                """);
        Files.setLastModifiedTime(replacement, modified);
        Files.move(replacement, entry, StandardCopyOption.REPLACE_EXISTING);
        assertThatThrownBy(() -> WorkspaceFileProcess.read(node, entry.toString(), Map.of()))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> assertThat(error.getCode()).isEqualTo("workspace_files_unsupported"));
        assertThat(temp.resolve("unexpected")).doesNotExist();
    }

    // 【補足】Mockito の mockStatic で静的メソッド HostCommandRunner.run() を差し替え、実プロセスを起動せずに
    // ハンドシェイクの回数（probes）を数える。try-with-resources を抜けると static モックは解除される。
    // 期待する動作:
    // 1. 1 回目の --help は終了コード 1 で失敗 → read は例外。失敗結果はキャッシュしない
    // 2. 次の read で再ハンドシェイク（probes=2）して成功、その次の read はキャッシュを使う（probes=2 のまま）
    // 3. node ファイルの中身（サイズ）を変えると識別情報が変わり再ハンドシェイク（probes=3）
    // 4. "node" という相対名（PATH 解決が必要）はキャッシュせず毎回ハンドシェイク（probes=5）
    // run() の総呼び出し回数 10 = ハンドシェイク 5 回 + 本処理 5 回（最初の失敗時は本処理なし）。
    @Test
    void reprobesChangedNodeAndRelativePathsAndRetriesFailedHandshakes() throws Exception {
        Path node = Files.writeString(temp.resolve("node"), "node-version-one");
        Path entry = Files.writeString(temp.resolve("entry"), "entry");
        var help = new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1,
                "capabilities", Map.of("workspaceFiles", 1))));
        var result = new HostCommandRunner.Result(0, JsonCodec.encode(Map.of("protocolVersion", 1, "ok", true, "result", Map.of())));
        var probes = new java.util.concurrent.atomic.AtomicInteger();
        try (var runner = mockStatic(HostCommandRunner.class)) {
            runner.when(() -> HostCommandRunner.run(any(), any(), any())).thenAnswer(call -> {
                List<String> command = call.getArgument(0);
                if (!command.contains("--help")) {
                    return result;
                }
                return probes.incrementAndGet() == 1 ? new HostCommandRunner.Result(1, new byte[0]) : help;
            });
            assertThatThrownBy(() -> WorkspaceFileProcess.read(node.toString(), entry.toString(), Map.of()))
                    .isInstanceOf(RuntimeBrokerException.class);
            WorkspaceFileProcess.read(node.toString(), entry.toString(), Map.of());
            WorkspaceFileProcess.read(node.toString(), entry.toString(), Map.of());
            assertThat(probes.get()).isEqualTo(2);
            Files.writeString(node, "node-version-two-updated");
            WorkspaceFileProcess.read(node.toString(), entry.toString(), Map.of());
            assertThat(probes.get()).isEqualTo(3);
            WorkspaceFileProcess.read("node", entry.toString(), Map.of());
            WorkspaceFileProcess.read("node", entry.toString(), Map.of());
            assertThat(probes.get()).isEqualTo(5);
            runner.verify(() -> HostCommandRunner.run(any(), any(), any()), times(10));
        }
    }

    // 【補足】実行中の node の絶対パス（process.execPath）を取得する補助関数。
    // システムプロパティ node.executable が指定されていればそれを、無ければ PATH 上の "node" を使う。
    private static String nodePath() {
        var result = HostCommandRunner.run(List.of(System.getProperty("node.executable", "node"),
                "-p", "process.execPath"), new byte[]{'\n'}, Duration.ofSeconds(5));
        assertThat(result.exitCode()).isZero();
        return new String(result.stdout(), java.nio.charset.StandardCharsets.UTF_8).strip();
    }
}
