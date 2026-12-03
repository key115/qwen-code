package com.alibaba.acp.sdk.session.event.consumer;

import com.alibaba.acp.sdk.protocol.agent.request.ReadTextFileRequest;
import com.alibaba.acp.sdk.protocol.agent.request.ReadTextFileRequest.ReadTextFileRequestParams;
import com.alibaba.acp.sdk.session.event.consumer.exception.EventConsumeException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import static com.alibaba.acp.sdk.protocol.jsonrpc.Error.ErrorCode.RESOURCE_NOT_FOUND;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: FileEventSimpleConsumer（エージェントからの fs/read_text_file 要求を、
// クライアント側のローカルファイルを読んで応える既定実装）の単体テスト。
// 行範囲指定（line = 開始行（1 始まり）, limit = 行数）、改行の正規化（CRLF → LF、末尾改行の補完）、
// 文字コード指定、既定の最大行数（1000 行）、ファイルが無いときのエラー内容を検証する。
// エージェントはこの内容をそのままモデルに渡すため、行の欠落や改行の揺れがあると編集位置がずれる原因になる。
class FileEventSimpleConsumerTest {
    // 【補足】JUnit 5 がテストごとに作って後で消してくれる一時ディレクトリ。
    @TempDir
    Path temporary;

    private final FileEventSimpleConsumer consumer = new FileEventSimpleConsumer();

    // 【補足】範囲指定なしならファイル全体を改行付きでそのまま返す。
    @Test
    void returnsTextNewlinesForWholeFileReads() throws Exception {
        Path file = write("alpha\nbeta\n");

        assertEquals("alpha\nbeta\n", read(file, null, null));
    }

    // 【補足】最終行に改行が無くても、返す内容では末尾に改行を補う（行単位で扱うため）。
    @Test
    void appendsAFinalNewlineToAnUnterminatedLastLine() throws Exception {
        assertEquals("alpha\nbeta\n", read(write("alpha\nbeta"), null, null));
    }

    // 【補足】line=2, limit=1 なら 2 行目だけを返す（行番号は 1 始まり）。
    @Test
    void returnsOnlyTheRequestedLineRange() throws Exception {
        Path file = write("alpha\nbeta\ngamma\n");

        assertEquals("beta\n", read(file, 2, 1));
    }

    // 【補足】Windows 形式の CRLF は LF に正規化するが、空行は消さずに保つ。
    @Test
    void keepsBlankLinesWhenNormalizingCrLfInput() throws Exception {
        Path file = write("alpha\r\n\r\nbeta\r\n");

        assertEquals("alpha\n\nbeta\n", read(file, null, null));
    }

    // 【補足】setCharset() で指定した文字コード（ここでは ISO-8859-1）でデコードすること（é が化けない）。
    @Test
    void preservesTheConfiguredCharset() throws Exception {
        Path file = temporary.resolve("latin1.txt");
        Files.write(file, "caf\u00e9\n".getBytes(StandardCharsets.ISO_8859_1));
        consumer.setCharset(StandardCharsets.ISO_8859_1);

        assertEquals("caf\u00e9\n", read(file, null, null));
    }

    // 【補足】空ファイルなら空文字列を返す（改行を補わない）。
    @Test
    void returnsAnEmptyStringForAnEmptyFile() throws Exception {
        assertEquals("", read(write(""), null, null));
    }

    // 【補足】limit 未指定時は既定の 1000 行で打ち切る。巨大ファイルでモデルのコンテキストを溢れさせないため。
    @Test
    void retainsTheDefaultLineLimit() throws Exception {
        StringBuilder input = new StringBuilder();
        for (int line = 1; line <= 1001; line++) {
            input.append("line-").append(line).append('\n');
        }

        String result = read(write(input.toString()), null, null);

        assertTrue(result.contains("line-1000"));
        assertFalse(result.contains("line-1001"));
    }

    // 【補足】ファイルが無い場合は JSON-RPC エラー RESOURCE_NOT_FOUND を持つ例外を投げ、data にパスを入れる。
    @Test
    void preservesTheMissingFileError() {
        Path missing = temporary.resolve("missing.txt");

        EventConsumeException failure = assertThrows(EventConsumeException.class, () -> read(missing, null, null));

        assertEquals(RESOURCE_NOT_FOUND.getCode(), failure.getError().getCode());
        assertEquals(missing.toString(), failure.getError().getData());
    }

    // 【補足】一時ディレクトリに UTF-8 でファイルを書き出すヘルパー。
    private Path write(String content) throws Exception {
        Path file = temporary.resolve("content.txt");
        Files.write(file, content.getBytes(StandardCharsets.UTF_8));
        return file;
    }

    // 【補足】ReadTextFileRequest を組み立てて consumer に渡し、返ってきた content を取り出すヘルパー。
    private String read(Path file, Integer line, Integer limit) {
        ReadTextFileRequestParams params = new ReadTextFileRequestParams();
        params.setPath(file.toString());
        params.setLine(line);
        params.setLimit(limit);
        return consumer.onReadTextFileRequest(new ReadTextFileRequest(params)).getContent();
    }
}
