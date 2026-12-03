package com.alibaba.qwen.code.managedagent.persistence;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

// 【補足】このファイルの役割: O4MySqlDatabase.validateUrl() / databaseUrl() の単体テスト。
// O4 系の結合テスト（O4MySqlGate など）は外部から渡された MySQL URL に対して CREATE/DROP DATABASE を
// 実行するため、誤って本番 DB を指したり、URL 経由でパスワードなどの秘密情報がログに漏れたりしないよう
// 「qwen_o4_ で始まる専用 DB 名」「許可された接続オプションだけ」に URL を制限している。
// ここではその安全ゲートが (1) 正しい URL を受け入れ DB 名だけを差し替えること、
// (2) 危険な URL を拒否し、例外メッセージに秘密情報を含めないこと、を確認する。
// @ParameterizedTest + @ValueSource は JUnit 5 の機能で、配列の各文字列ごとにテストメソッドを 1 回ずつ実行する。
class O4MySqlDatabaseTest {
    // 【補足】安全な URL は検証を通過し、databaseUrl() がパス末尾の DB 名だけを置き換え、
    // クエリ部分（接続オプション）はそのまま残すことを確認する。テストごとに作る専用 DB へ同じ接続設定で
    // つなぐために必要な振る舞い。
    @ParameterizedTest
    @ValueSource(strings = {
            "jdbc:mysql://127.0.0.1:3306/qwen_o4_seed", // IPv4 + ポート指定の基本形
            "jdbc:mysql://[::1]:3306/qwen_o4_seed", // IPv6 ループバック
            "jdbc:mysql://db.internal/qwen_o4_seed?allowPublicKeyRetrieval=true&useSSL=false", // 許可リスト内のオプション
            "jdbc:mysql://db.internal/qwen_o4_seed?sslMode=VERIFY_IDENTITY&characterEncoding=UTF-8&connectTimeout=5000&socketTimeout=10000" // 許可オプションを複数並べた形
    })
    void acceptsSafeConnectionOptionsAndPreservesThemForTheOwnedDatabase(String url) {
        assertThatCode(() -> O4MySqlDatabase.validateUrl(url)).doesNotThrowAnyException();
        assertThat(O4MySqlDatabase.databaseUrl(url, "qwen_o4_owned"))
                .isEqualTo(url.replace("qwen_o4_seed", "qwen_o4_owned"));
    }

    // 【補足】危険な URL はすべて IllegalArgumentException で拒否され、しかもメッセージに "secret" が
    // 含まれないこと（URL をそのままエラーに出すと CI ログにパスワード等が残るため）を確認する。
    @ParameterizedTest
    @ValueSource(strings = {
            "jdbc:mysql://127.0.0.1/production", // DB 名が qwen_o4_ で始まらない（本番 DB 誤爆防止）
            "jdbc:mysql://user:secret@127.0.0.1/qwen_o4_seed", // URL にユーザー情報（認証情報）を埋め込んでいる
            "jdbc:mysql://127.0.0.1/qwen_o4_seed?user=secret", // 許可リスト外のオプション user
            "jdbc:mysql://127.0.0.1/qwen_o4_seed?password=secret", // パスワードをクエリで渡している
            "jdbc:mysql://127.0.0.1/qwen_o4_seed?authenticationPlugins=secret", // 許可リスト外の認証プラグイン指定
            "jdbc:mysql://127.0.0.1/qwen_o4_seed#secret", // フラグメント（#以降）付き
            "jdbc:mysql://127.0.0.1/qwen_o4_seed?useSSL=false&", // 末尾の空オプション（"&" だけ）
            "jdbc:mysql://127.0.0.1/qwen_o4_seed?useSSL=secret%26password%3Dsecret" // % エンコードで password= を密輸しようとする値
    })
    void rejectsUnsafeAddressesWithoutEchoingTheirContents(String url) {
        assertThatThrownBy(() -> O4MySqlDatabase.validateUrl(url))
                .isInstanceOf(IllegalArgumentException.class).hasMessageNotContaining("secret");
    }
}
