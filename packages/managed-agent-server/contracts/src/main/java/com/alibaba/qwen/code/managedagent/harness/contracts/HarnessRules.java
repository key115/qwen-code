package com.alibaba.qwen.code.managedagent.harness.contracts;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: Harness と Java 側で同じ結果を出さなければならない「規則」を、
// SDK に直接依存せずに使うためのインターフェース。
// 実装は adapters の SdkHarnessRules（デーモン SDK の SubmitHarnessTurn / HostedPermissionRules に委譲）で、
// server の HarnessConfiguration が Bean として登録し、persistence（JdbcManagedSessionStore,
// ManagedSideQueryStore など）が使う。
public interface HarnessRules {
    // 【補足】ターン入力（メッセージのリスト）のダイジェスト（ハッシュ）を計算する。Harness 側と同じ
    // 計算方法なので、送信済み内容と保存済み内容が同一かを照合できる（二重送信や改ざんの検出）。
    public String payloadDigest(List<Map<String, Object>> input);
    public Map<String, List<String>> permissionRules(Map<?, ?> rules);
    // 【補足】permissionRules: 型の緩い Map（JSON 由来など）を検証して「種別 → ルール文字列のリスト」へ正規化する。
    // nonEmptyPermissionRules: 空のリストを持つエントリを取り除いた権限ルールを返す。
    public Map<String, List<String>> nonEmptyPermissionRules(Map<String, List<String>> rules);
}
