package com.alibaba.qwen.code.managedagent;

import com.alibaba.qwen.code.managedagent.adapters.workspace.ChildWorktreeGit;
import com.alibaba.qwen.code.managedagent.persistence.*;

import java.nio.file.Path;

// 【補足】このファイルの役割: verification モジュールの多数のテスト（130 超のファイル）が共有する
// テスト用ファクトリ・ユーティリティ集。
// - 本番コードのコンストラクタは引数が多く（Spring が DI で注入する前提）、テストで毎回すべて
//   書くと冗長なので、テストで不要な依存を null や既定値で埋めたオーバーロードを提供する。
// - モジュールのルートパス解決、ストア内部のフィールドを Reflection で読み書きする補助、
//   ワークツリー/ローカルファイル操作の実装（LocalWorktreeFiles 等）を後から注入する configure 群を持つ。
// Java の static ユーティリティクラスとして書かれており、TypeScript 側とは無関係。
public final class VerificationFixtures {
    private VerificationFixtures() { }

    // 【補足】managed-agent-server モジュール群のルート（packages/managed-agent-server）を返す。
    // 各 pom.xml が Surefire/Failsafe のシステムプロパティ managed.module.root に
    // ${project.basedir}/.. を渡す。未指定（IDE から直接実行など）の場合は ".." を作業ディレクトリ
    // 基準で解決する。
    public static Path moduleRoot() {
        return Path.of(System.getProperty("managed.module.root", "..")).toAbsolutePath().normalize();
    }

    // 【補足】リポジトリ全体のルート（qwen-code/）を返す。moduleRoot から 2 階層上
    // （packages/managed-agent-server → packages → リポジトリルート）。
    public static Path repositoryRoot() {
        return moduleRoot().resolve("../..").normalize();
    }

    // 【補足】セッション/ワークスペース管理の中心ストア ManagedAgentStore をテスト用に組み立てる。
    // 定義ストア（definitions）とライフサイクルストア（lifecycle）を使わないテスト向けの短縮版で、
    // 下の 9 引数版に null を渡して委譲する。
    public static ManagedAgentStore managedAgentStore(org.springframework.jdbc.core.JdbcTemplate jdbc,
            com.fasterxml.jackson.databind.ObjectMapper json, java.time.Clock clock,
            com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher publisher,
            JdbcManagedWorkspaceRegistry workspaces,
            com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings properties,
            com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules harnessRules) {
        return managedAgentStore(jdbc, json, clock, publisher, workspaces, properties, harnessRules, null, null);
    }

    public static ManagedAgentStore managedAgentStore(org.springframework.jdbc.core.JdbcTemplate jdbc,
            com.fasterxml.jackson.databind.ObjectMapper json, java.time.Clock clock,
            com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher publisher,
            JdbcManagedWorkspaceRegistry workspaces,
            com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings properties,
            com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules harnessRules,
            JdbcManagedAgentDefinitionStore definitions, JdbcWorkspaceLifecycleStore lifecycle) {
        // 【補足】ワークツリーのファイル操作はローカルファイルシステム実装、セッションのスキル管理は
        // JDBC 実装を固定で使う。拡張パッケージ・ワークツリーストア・拡張レコードなど残りの依存は
        // null（その機能を使わないテストでは参照されない前提）。
        return new ManagedAgentStore(jdbc, json, clock, publisher, workspaces, properties, harnessRules,
                new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles(),
                new JdbcManagedSessionSkills(jdbc, json, new com.alibaba.qwen.code.managedagent.model.RequestDigests(), null),
                null, lifecycle, definitions, null, null);
    }

    // 【補足】セッションのジャーナル（イベント記録）と書き込み元（writer）リースを扱う
    // JdbcManagedSessionStore のファクトリ群。引数の少ない版ほど多くの依存を既定値/null で埋め、
    // 最終的に一番下の全引数版へ委譲する（Java のオーバーロードによるデフォルト引数の代用）。
    public static JdbcManagedSessionStore managedSessionStore(org.springframework.jdbc.core.JdbcTemplate jdbc) {
        return managedSessionStore(jdbc, new JdbcManagedExtensionRecordStore(jdbc), null);
    }

    public static JdbcManagedSessionStore managedSessionStore(org.springframework.jdbc.core.JdbcTemplate jdbc,
            JdbcManagedExtensionRecordStore records) {
        return managedSessionStore(jdbc, records, null);
    }

    public static JdbcManagedSessionStore managedSessionStore(org.springframework.jdbc.core.JdbcTemplate jdbc,
            com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy credentials) {
        return managedSessionStore(jdbc, new JdbcManagedExtensionRecordStore(jdbc), null,
                null, null, null, null, null, credentials);
    }

    public static JdbcManagedSessionStore managedSessionStore(org.springframework.jdbc.core.JdbcTemplate jdbc,
            JdbcManagedExtensionRecordStore records, JdbcManagedActionStore actions) {
        // 【補足】WriterCredentialPolicy.unbound() は署名鍵を持たない（isBound()=false）ポリシーで、
        // 書き込みトークンを発行せず、最初に書き込み権を取った者が勝つ（first writer wins）動作になる
        // （WriterCredentialPolicyTest の unboundKeepsFirstWriterWins 参照）。資格情報の検証を主題に
        // しないテスト向け。
        return managedSessionStore(jdbc, records, actions, null, null, null, null, null,
                com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy.unbound());
    }

    public static JdbcManagedSessionStore managedSessionStore(org.springframework.jdbc.core.JdbcTemplate jdbc,
            JdbcManagedExtensionRecordStore records, JdbcManagedActionStore actions,
            JdbcWorkspaceExecutionStore execution,
            com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore sessions,
            com.alibaba.qwen.code.managedagent.contracts.artifact.ToolPublicationObjectStore objects,
            JdbcManagedToolResultStore results,
            com.alibaba.qwen.code.managedagent.contracts.event.JournalEventTransport transport,
            com.alibaba.qwen.code.managedagent.contracts.security.WriterCredentialPolicy credentials) {
        return new JdbcManagedSessionStore(jdbc, records, actions,
                new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules(),
                execution, sessions, objects, results, transport, credentials, null);
    }

    // 【補足】ManagedAgentStore は内部で処理を "Agent..." で始まる型の協調オブジェクト
    // （collaborator）に分割して保持している。テストから内部フィールドを差し替えたいとき、
    // そのフィールドを実際に持っている協調オブジェクトを Reflection で探す。
    // 1. store の宣言フィールドのうち型名が "Agent" で始まるものを取り出す
    // 2. それぞれの値（協調オブジェクト）を取得する
    // 3. 指定名 name のフィールドを持つものだけ残す（見つからなければ例外）
    // 同じ依存を複数の協調オブジェクトが共有していることがあるため List で返す。
    public static java.util.List<Object> agentStoreOwners(Object store, String name) {
        var owners = java.util.Arrays.stream(store.getClass().getDeclaredFields())
                .filter(field -> field.getType().getSimpleName().startsWith("Agent"))
                .map(field -> org.springframework.test.util.ReflectionTestUtils.getField(store, field.getName()))
                .filter(owner -> org.springframework.util.ReflectionUtils.findField(owner.getClass(), name) != null)
                .toList();
        if (owners.isEmpty()) {
            throw new IllegalArgumentException("No Agent collaborator owns " + name);
        }
        return owners;
    }

    // 【補足】内部フィールドの値を読む。複数の協調オブジェクトが持つ場合は、すべてが同一インスタンス
    // （isSameAs）であることも検証する。共有されるべき依存が食い違っていればテスト失敗にする。
    public static Object agentStoreField(Object store, String name) {
        var owners = agentStoreOwners(store, name);
        Object value = org.springframework.test.util.ReflectionTestUtils.getField(owners.getFirst(), name);
        for (Object owner : owners) {
            org.assertj.core.api.Assertions.assertThat(org.springframework.test.util.ReflectionTestUtils.getField(owner, name))
                    .as(name).isSameAs(value);
        }
        return value;
    }

    // 【補足】内部フィールドを差し替える。所有する協調オブジェクトすべてに同じ値を設定し、
    // 一部だけ差し替わって不整合になるのを防ぐ（テストでモックやスパイを注入する用途）。
    public static void setAgentStoreField(Object store, String name, Object value) {
        for (Object owner : agentStoreOwners(store, name)) {
            org.springframework.test.util.ReflectionTestUtils.setField(owner, name, value);
        }
    }

    // 【補足】以下の configure 群は、本番では Spring が後から注入するファイル操作の実装
    // （ワークツリー用 LocalWorktreeFiles、ホスト上のファイル操作 WorkspaceFileProcess、
    // Git ワークツリー操作 SessionWorktreeGit など）を、new で作ったストアに手動で設定する。
    // 設定しないとファイル操作時に未構成として失敗するため、テストは生成直後にこれを通す。
    // 戻り値は引数そのもので、`var s = configure(new X(...))` のように 1 行で書けるようにしている。
    public static JdbcSessionWorktreeStore configure(JdbcSessionWorktreeStore store) {
        store.configureWorktreeFiles(
                new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles());
        return store;
    }

    public static WorkspaceFileStore configure(WorkspaceFileStore store) {
        store.configureWorktreeFiles(
                new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles());
        store.configureLocalFiles(
                new com.alibaba.qwen.code.runtimebroker.host.WorkspaceFileProcess());
        return store;
    }

    public static WorkspaceFileUploadStore configure(WorkspaceFileUploadStore store) {
        store.configureLocalFiles(
                new com.alibaba.qwen.code.runtimebroker.host.WorkspaceFileProcess());
        return store;
    }

    public static JdbcManagedUserMessageStore configure(JdbcManagedUserMessageStore store) {
        store.configureWorktreeFiles(
                new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles());
        return store;
    }

    public static JdbcWorkspaceExecutionStore configure(JdbcWorkspaceExecutionStore store) {
        store.configureWorktreeFiles(
                new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles());
        return store;
    }

    public static com.alibaba.qwen.code.managedagent.workspace.SessionWorktreeService configure(com.alibaba.qwen.code.managedagent.workspace.SessionWorktreeService service) {
        service.configureWorktreeFiles(new com.alibaba.qwen.code.managedagent.adapters.workspace.LocalWorktreeFiles(),
                (git, timeout) -> new com.alibaba.qwen.code.managedagent.adapters.workspace.SessionWorktreeGit(new ChildWorktreeGit(git, timeout)));
        return service;
    }
}
