package com.alibaba.qwen.code.managedagent.architecture;

import com.tngtech.archunit.core.domain.JavaClasses;
import com.tngtech.archunit.core.importer.ClassFileImporter;
import org.junit.jupiter.api.Test;

import java.nio.file.Path;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;

// 【補足】このファイルの役割: managed-agent-server の Maven マルチモジュール構成の「アーキテクチャ境界」を検証するテスト。
// ArchUnit（クラスファイルを解析して依存関係を検査するライブラリ）で各モジュールの target/classes を読み込み、
//   1. 同じクラスが複数モジュールに存在しないこと、1 つのパッケージが複数モジュールに分割されていないこと（split package 禁止）
//   2. 各モジュールが許可されたモジュールにだけ依存すること（例: contracts は自分以外に依存しない）
//   3. 特定の外部ライブラリ（daemon、OSS、RocketMQ、Spring、JDBC、java.net.http、ProcessBuilder）を使ってよいモジュールの制限
// を確認する。境界が崩れると、例えば契約（contracts）層にフレームワーク依存が入り込み、差し替えや再利用ができなくなる。
// 事前に各モジュールのコンパイル（target/classes の生成）が必要。
class ModuleArchitectureTest {
    @Test
    void compiledModulesRespectTheirBoundariesAndOwnTheirPackages() {
        var modules = new LinkedHashMap<String, JavaClasses>();
        for (String module : List.of("contracts", "control-plane", "runtime-broker", "persistence", "runtime-http", "runtime-host", "runtime-local", "runtime-external", "runtime-ssh", "runtime-static", "adapters", "server")) {
            var classes = new ClassFileImporter().importPath(Path.of("..", module, "target", "classes"));
            assertThat(classes).as("compiled classes of %s", module).isNotEmpty();
            modules.put(module, classes);
        }
        // 【補足】owners: クラス名 → 所属モジュール、packages: パッケージ名 → 所属モジュール。重複・分割パッケージの検出に使う。
        Map<String, String> owners = new HashMap<>();
        Map<String, String> packages = new HashMap<>();
        modules.forEach((module, classes) -> classes.forEach(type -> {
            assertThat(owners.put(type.getName(), module)).as("duplicate class %s", type.getName()).isNull();
            String previous = packages.putIfAbsent(type.getPackageName(), module);
            assertThat(previous == null || previous.equals(module)).as("split package %s: %s / %s", type.getPackageName(), previous, module).isTrue();
        }));
        // 【補足】各クラスの直接依存先を調べ、依存先がどのモジュールに属するか（owner）を確認する。
        // owner が null の依存先は JDK や外部ライブラリのクラスで、モジュール間の許可リストではなく下の個別ルールで判定する。
        modules.forEach((module, classes) -> classes.forEach(type -> type.getDirectDependenciesFromSelf().forEach(dependency -> {
            String target = dependency.getTargetClass().getName();
            String owner = owners.get(target);
            // 【補足】モジュールごとの依存許可リスト（Java の switch 式）。server は最上位で多くに依存でき、contracts は最下位で自分のみ。
            Set<String> permitted = switch (module) {
                case "server" -> Set.of("server", "contracts", "control-plane", "runtime-broker", "persistence",
                        "adapters", "runtime-http", "runtime-host");
                case "contracts" -> Set.of("contracts");
                case "adapters", "runtime-local", "runtime-ssh" -> Set.of(module, "contracts", "runtime-http", "runtime-host");
                case "runtime-external" -> Set.of(module, "contracts", "runtime-http");
                default -> Set.of(module, "contracts");
            };
            assertThat(owner == null || permitted.contains(owner)).as("%s: %s", module, dependency.getDescription()).isTrue();
            if (!module.equals("server") && !module.equals("adapters")) {
                assertThat(target).doesNotStartWith("com.alibaba.qwen.code.daemon.").doesNotStartWith("com.aliyun.oss.").doesNotStartWith("org.apache.rocketmq.");
            }
            if (module.equals("contracts") || module.startsWith("runtime-")) {
                assertThat(target).doesNotStartWith("org.springframework.");
            }
            if (module.equals("contracts") || module.equals("control-plane") || module.startsWith("runtime-")) {
                assertThat(target).doesNotStartWith("java.sql.").doesNotStartWith("javax.sql.").doesNotStartWith("org.springframework.jdbc.");
            }
            if (module.equals("contracts")) {
                assertThat(target).doesNotStartWith("java.net.http.");
                assertThat(target).isNotEqualTo("java.lang.ProcessBuilder");
            }
            if (module.equals("server")) {
                assertThat(target).doesNotStartWith("com.alibaba.qwen.code.daemon.").doesNotStartWith("com.aliyun.oss.").doesNotStartWith("org.apache.rocketmq.");
            }
        })));
    }
}
