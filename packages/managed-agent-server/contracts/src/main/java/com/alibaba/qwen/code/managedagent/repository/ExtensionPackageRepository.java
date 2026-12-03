package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Operation;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Package;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Settings;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SettingsCommand;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceImport;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.SourceOrigin;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.StandaloneSkill;

import java.util.List;
import java.util.Map;
import java.util.Optional;

// 【補足】このファイルの役割: Workspace ごとの拡張機能パッケージ（skills / commands / MCP などの束）のカタログ、
// 公開（publish）・ソース取り込み（source import）の非同期操作、拡張機能の設定値を DB に保存・取得するリポジトリの契約。
// - 実装は persistence の JdbcExtensionPackageRepository。アーカイブ本体（zip 等）はここではなく別の
//   アーカイブストアに置き、ここではメタデータとダイジェストを扱う。
// - 利用元は control-plane の ManagedExtensionPackageService（公開・取り込み・設定の API）と
//   ManagedSkillCatalogService（セッションで使えるスキル一覧）。
// - 引数の tenant / actor / workspace は「誰が・どの Workspace に対して」操作するか。operationId と requestDigest は
//   冪等性のため（同じ操作 ID で内容の違う要求が来たら拒否、同じなら前回の結果を返す）。
// 【補足】公開の 2 段階の流れ（ManagedExtensionPackageService.publish）:
//   1. preparePublish(): 操作行を作る（既に完了済みなら state="settled" の操作がそのまま返る）
//   2. アーカイブをストアへ保存
//   3. finishPublish(): 保存したバイト数とともに操作を確定し、カタログに載せる
public interface ExtensionPackageRepository {
    // 【補足】権限チェックのコールバック。require(write) は読み取り（false）／書き込み（true）権限が無ければ例外を投げる。
    // リポジトリは DB のトランザクション内（Workspace 行をロックした後）でこれを呼ぶので、チェックと更新の間に
    // 権限が変わる競合を避けられる。サービス側は `write -> requireAccess(...)` というラムダで渡す。
    // @FunctionalInterface は「抽象メソッドが 1 つだけ」であることをコンパイラに確認させる注釈で、ラムダで実装できる。
    @FunctionalInterface
    public interface Access {
        public void require(boolean write); }
    // 【補足】Workspace のカタログに載っている全パッケージ。
    public List<Package> list(String tenant, String workspace);
    // 【補足】ある拡張機能の最新リビジョン（更新時に前の版と名前空間・取り込み元を照合するため）。
    public Optional<Package> findLatestCatalogPackage(String tenant, String workspace, String extensionId);
    // 【補足】pin（拡張機能 ID・リビジョン・ダイジェスト）で特定したパッケージ。
    public Package get(String tenant, String workspace, Pin pin);
    // 【補足】pin の拡張機能に設定値が保存されているか。
    public boolean hasSettings(String tenant, String workspace, Pin pin);
    // 【補足】取り込み元・単独スキル情報なしで公開を準備する省略版（下の完全版へ null を渡して委譲）。
    public default Operation preparePublish(String tenant, String actor, String workspace, String extensionId,
            String id, String digest, String operationId, String requestDigest, String encodedManifest, Access access) {
        return preparePublish(tenant, actor, workspace, extensionId, id, digest, operationId, requestDigest, encodedManifest, null, null, false, access);
    }
    // 【補足】公開の準備（完全版）。extensionId は既存拡張機能の更新なら ID、新規なら null。id は確定した拡張機能 ID、
    // digest はアーカイブのダイジェスト、encodedManifest は JSON 化したマニフェスト、source は外部ソースから取り込んだ場合の
    // 出所、skill は単独スキルのメタデータ、sessionDefault はセッションで既定有効にするか。
    public Operation preparePublish(String tenant, String actor, String workspace, String extensionId,
            String id, String digest, String operationId, String requestDigest, String encodedManifest, SourceOrigin source, StandaloneSkill skill, boolean sessionDefault, Access access);
    // 【補足】pin のパッケージが単独スキルならそのメタデータ（スキルカタログ表示用）。
    public StandaloneSkill standaloneSkill(String tenant, String workspace, Pin pin);
    // 【補足】同じ操作 ID・要求ダイジェストの既存操作を探す（冪等な再送の判定用）。
    public Operation findOperation(String tenant, String actor, String workspace, String operationId, String requestDigest, Access access);
    // 【補足】操作で公開されたパッケージ。
    public Package publication(String tenant, String workspace, Operation operation);
    // 【補足】ソース取り込み要求を記録する（同じ操作 ID で内容が違えば拒否）。sourceImport() はその要求を読み戻す（要求者本人のみ）。
    public void prepareSourceImport(String tenant, String actor, String workspace, String operationId, String requestDigest, SourceImport command, Access access);
    public SourceImport sourceImport(String tenant, String actor, String workspace, String operationId, Access access);
    // 【補足】アーカイブ保存後に公開を確定する。length は保存したアーカイブのバイト数。
    public Operation finishPublish(String tenant, String actor, String workspace, String id,
            String digest, String operationId, long length, Operation operation, Access access);
    // 【補足】操作 ID で操作の状態を取得する（API の操作状態照会用）。
    public Operation operation(String tenant, String actor, String workspace, String operationId, Access access);
    // 【補足】拡張機能の設定（リビジョンと設定済みキー名のみ。値は返さない）。
    public Settings settings(String tenant, String actor, String workspace, String extensionId, Access access);
    // 【補足】設定値を保存する。plaintext は値を直列化したバイト列で、実装側で暗号化して保存する。
    // command.expectedRevision による楽観的排他制御で、他者の更新と競合したら拒否する。
    public Operation saveSettings(String tenant, String actor, String workspace, String extensionId,
            String operationId, String requestDigest, SettingsCommand command, byte[] plaintext, Access access);
    // 【補足】指定リビジョンの設定値（復号済みのキー → 値）。ManagedExtensionPackageService.resolvePin() が pin を実行用に解決するときに使う。
    public Map<String, String> settingsValues(String tenant, String workspace, String extensionId, long revision);
}
