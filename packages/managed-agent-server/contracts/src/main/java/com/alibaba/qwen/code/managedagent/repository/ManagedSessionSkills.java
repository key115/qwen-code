package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.fasterxml.jackson.databind.JsonNode;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: セッションで有効なスキル（エージェントに追加の手順や知識を与える拡張機能）の一覧を
// 保存・取得するストアの契約。実装は persistence の JdbcManagedSessionSkills。
// 利用元: adapters の QwenHostedHarnessConnector / HarnessPoolConnector（セッション起動時に Harness へスキルを渡す）、
// control-plane の ManagedSkillCatalogService / ManagedSessionResourcesService（スキル一覧 API）。
// スキル 1 件は Map<String, Object>（JSON オブジェクト相当）で表す。
public interface ManagedSessionSkills {
    // 【補足】起動参照（launch reference）に記録されたスキル一覧を読む。
    public List<Map<String, Object>> fromLaunchReference(String tenant, String session,
            JsonNode ref);

    // 【補足】セッションで実際に有効なスキル一覧。作成時に保存したスナップショットがあればそれを、無ければ固定された
    // エージェント定義の skills を使う（定義が無いセッションなら空）。
    public List<Map<String, Object>> effective(SessionRecord session);

    // 【補足】セッション作成時に保存したスキル一覧のスナップショット（ダイジェストで改ざんを検証して読む）。無ければ null。
    public List<Map<String, Object>> snapshot(String tenant, String session);

    // 【補足】セッション作成時に利用者が選んだ拡張機能（pin のリスト）の読み書き。
    public Map<String, Object> initialSelection(String tenant, String session);

    public void saveInitialSelection(String tenant, String session,
            List<ManagedExtensionPackages.Pin> pins);

    // 【補足】スキル一覧を保存する。serverLoopInjected は、/loop 用のスキルをサーバー側で自動注入したかの印
    // （子セッション作成時に、親の /loop スキルの由来を判定するのに使う。ManagedLoopSkill 参照）。
    public void save(String tenant, String session, List<Map<String, Object>> skills);

    public void save(String tenant, String session, List<Map<String, Object>> skills,
            boolean serverLoopInjected);

    public boolean serverLoopInjected(String tenant, String session);
}
