package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: 親クラス ManagedSessionModelConfigTest（Session ごとのモデル設定の検証）の
// 全テストを、H2 ではなく本物の MySQL 上で再実行する結合テスト（IT = Integration Test）。
// テストメソッドはすべて親クラスから継承し、このクラスは接続先の差し替えだけを行う。

import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

class ManagedSessionModelConfigMySqlIT extends ManagedSessionModelConfigTest {
    // 【補足】@DynamicPropertySource: Spring のテストコンテキスト起動前に呼ばれ、プロパティを実行時の値で
    // 追加・上書きする仕組み。親クラスの @SpringBootTest に書かれた H2 の datasource 設定を、
    // -Dmysql.url などのシステムプロパティで与えた MySQL 接続先に置き換える。
    // URL が jdbc:mysql:// で始まらない場合は即座に失敗させ、誤って別の DB に繋いでデータを壊すのを防ぐ。
    // 値は Supplier（() -> url）で渡す。Spring が必要になった時点で値を取り出すため。
    @DynamicPropertySource
    static void datasource(DynamicPropertyRegistry registry) {
        String url = System.getProperty("mysql.url");
        if (url == null || !url.startsWith("jdbc:mysql://")) {
            throw new IllegalArgumentException("A disposable MySQL test database URL is required");
        }
        registry.add("spring.datasource.url", () -> url);
        registry.add("spring.datasource.username", () -> System.getProperty("mysql.user", "root"));
        registry.add("spring.datasource.password", () -> System.getProperty("mysql.password", ""));
        registry.add("spring.datasource.driver-class-name", () -> "com.mysql.cj.jdbc.Driver");
    }
}
