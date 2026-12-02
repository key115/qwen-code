package com.alibaba.qwen.code.managedagent;

import org.springframework.boot.test.context.SpringBootTest;

/**
 * The inherited-extension reads on real MySQL. #17261 was a committed-state predicate the record
 * reader restated in SQL, so the H2 arm alone cannot establish it: the kind column is VARBINARY and
 * the two engines do not compare it identically, which is exactly why the old SQL bound the kind
 * names as identities instead of literals. This run proves the coarse SQL filter plus the shared
 * Java predicate answer the same question on the production engine.
 *
 * 継承した拡張の読み取りを実際の MySQL で検証する。#17261 は、コミット済みかどうかの判定を
 * レコード読み取り側が SQL に重ねて記述していたことに関係する。kind 列は VARBINARY で、H2 と
 * MySQL では比較の動作が同じでない。従来の SQL が種別名をリテラルとせず識別子としてバインドし
 * ていた理由でもあり、H2 の検査だけでは十分でない。本番と同じエンジンで、大まかな SQL フィルター
 * と共有の Java 判定の組み合わせが同じ結果を出すことを確認する。
 */
@SpringBootTest(properties = {
        "spring.datasource.url=${mysql.url}",
        "spring.datasource.driver-class-name=com.mysql.cj.jdbc.Driver",
        "spring.datasource.username=${mysql.user}",
        "spring.datasource.password=${mysql.password:}",
        "qwen.managed-agent.harness.enabled=false"
})
class ManagedInheritedExtensionConfigurationMySqlIT
        extends ManagedInheritedExtensionConfigurationTest {
}
