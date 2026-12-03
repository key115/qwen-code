package com.alibaba.qwen.code.managedagent;
// 【補足】このファイルの役割: 親クラス ManagedExtensionConfigurationAdmissionTest の全テストを、H2 インメモリ DB ではなく
// 本物の MySQL に対して再実行するための結合テスト（IT = Integration Test）。
// - 本体はクラス宣言だけで、テストメソッドはすべて親クラスから継承する（JUnit 5 は継承した @Test も実行する）。
// - @SpringBootTest の properties で親クラスの H2 用 datasource 設定を MySQL 用に上書きする。
//   ${mysql.url} などは Maven 実行時に -Dmysql.url=... で渡すシステムプロパティ。
//   ${mysql.password:} の「:」以降は既定値（空文字）。
// - harness.enabled=false で Hosted Harness（CLI プロセス）を起動しない。DB 層の挙動だけを見たいため。
// - H2 の MySQL 互換モードでは見えない差異（照合順序・ロック・制約・SQL 方言）を本番と同じ DB で確認するのが目的。

import org.springframework.boot.test.context.SpringBootTest;

@SpringBootTest(properties = {
        "spring.datasource.url=${mysql.url}",
        "spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
        "spring.datasource.username=${mysql.user}",
        "spring.datasource.password=${mysql.password:}",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedExtensionConfigurationMySqlIT extends ManagedExtensionConfigurationAdmissionTest {
}
