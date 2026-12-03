package com.alibaba.qwen.code.managedagent;

import org.springframework.boot.test.context.SpringBootTest;

// 【補足】このファイルの役割: ManagedApprovalChangeTest（既定は組み込み H2 で実行）のテストを、
// そのまま本物の MySQL に対して再実行するための結合テスト（IT = Integration Test）。
// - 親クラスを継承するだけで中身は空。JUnit 5 は親クラスの @Test メソッドも継承して実行するため、
//   同じ検証を「H2 版」と「MySQL 版」の 2 通りで回せる。
// - ${mysql.url} 等は Maven の mysql-integration プロファイル（verification/pom.xml）で
//   failsafe プラグイン経由で渡される接続情報。ファイル名が *IT なので通常の surefire 単体テストでは走らない。
// - harness.enabled=false: 実エージェント（Qwen Code ハーネス）を起動せず、DB と承認ロジックだけを検証する。
// - 目的: H2 の MySQL 互換モードでは見えない SQL 方言差・ロック挙動の差で承認変更が壊れないことを保証する。

@SpringBootTest(properties = {
        "spring.datasource.url=${mysql.url}",
        "spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
        "spring.datasource.username=${mysql.user}",
        "spring.datasource.password=${mysql.password:}",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedApprovalChangeMySqlIT extends ManagedApprovalChangeTest {
}
