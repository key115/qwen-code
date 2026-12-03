package com.alibaba.qwen.code.cli;

import java.util.List;

import com.alibaba.qwen.code.cli.transport.TransportOptions;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Tag;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import static org.junit.jupiter.api.Assertions.*;

// 【補足】このファイルの役割: QwenCodeCli（Java SDK の入口となるユーティリティ）の simpleQuery() を、
// 実際に Qwen Code CLI プロセスを起動して呼び出す結合テスト。
// @Tag("integration") が付いているため、通常の単体テスト実行からは除外できる（CLI のインストールとモデルへの接続が必要）。
// 結果の中身はモデル次第なので、「例外なく結果リストが返る」ことだけを確認している。
@Tag("integration")
class QwenCodeCliTest {

    private static final Logger log = LoggerFactory.getLogger(QwenCodeCliTest.class);
    // 【補足】既定の設定でプロンプトを 1 回送り、応答テキストのリストが返ることを確認する。
    @Test
    void simpleQuery() {
        List<String> result = QwenCodeCli.simpleQuery("hello world");
        log.info("simpleQuery result: {}", result);
        assertNotNull(result);
    }

    // 【補足】TransportOptions でモデル名（qwen-plus）を指定した場合も同様に応答が返ることを確認する。
    @Test
    void simpleQueryWithModel() {
        List<String> result = QwenCodeCli.simpleQuery("hello world", new TransportOptions().setModel("qwen-plus"));
        log.info("simpleQueryWithModel result: {}", result);
        assertNotNull(result);
    }
}
