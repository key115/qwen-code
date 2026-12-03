package com.alibaba.qwen.code.managedagent.catalog;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages.Pin;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceToolProfiles;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionSkills;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSkill;
import com.alibaba.qwen.code.managedagent.repository.ExtensionPackageRepository;
import com.alibaba.qwen.code.managedagent.repository.ManagedSessionSkills;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;

import java.util.ArrayList;
import java.util.List;

// 【補足】このファイルの役割: セッションでユーザーが呼び出せるスキル（Skill: /コマンド的に起動できる
// 手順書・機能パッケージ）の一覧を返すサービス。Web Shell の入力補完などで使う。
// 呼び出し元: server/.../api/ManagedSessionSkillsController
//   （GET /v1/agents/sessions/{sessionId}/skills、POST /api/agent/web-shell/v1/session-skills/query）。
// スキルの出どころは 2 系統:
//   (a) エージェント定義などに由来する「有効なスキル」（ManagedSessionSkills.effective()）
//   (b) 拡張パッケージ（extension package）としてセッションにインストールされたスキル
@Service
public class ManagedSkillCatalogService {
    private final ManagedAgentService sessions;
    private final ManagedSessionSkills skills;
    private final ManagedSessionResourcesService resources;
    private final ExtensionPackageRepository packages;
    private final ObjectMapper json;

    public ManagedSkillCatalogService(ManagedAgentService sessions, ManagedSessionSkills skills, ManagedSessionResourcesService resources,
            ExtensionPackageRepository packages, @Qualifier("managedAgentObjectMapper") ObjectMapper json) {
        this.sessions = sessions;
        this.skills = skills;
        this.resources = resources;
        this.packages = packages;
        this.json = json;
    }

    // 【補足】読み取り専用トランザクション（REPEATABLE_READ）で実行し、複数テーブルを読む間に
    // 一貫したスナップショットを見るようにしている。
    // 処理の流れ:
    //   1. 閲覧権限確認。ワークスペース未割り当て、または READ（読み取り専用）ツールプロファイルのセッションは
    //      スキルを使えないので空リストを返す
    //   2. (a) の有効スキルから user_invocable が明示的に false のものを除外して WebShellSkill に変換
    //   3. (b) インストール済みスキルが記録されていればそれを追加（ManagedSessionResourcesService.installedSkills()）。
    //      まだ記録が無い（ランタイムが未起動などで Optional.empty）場合は、セッション作成時の初期選択
    //      （initialSelection の "extensions" ピン一覧）から単体スキルパッケージを引いて代用する
    //   4. 件数 256 超、名前 128 文字超、説明 4096 文字超があれば 409 エラー（クライアント側の上限保護）
    // 【補足】new TypeReference<List<Pin>>() { } は Jackson でジェネリクス型（List<Pin>）へ変換するための定番イディオム。
    // Java の型消去（type erasure）で実行時に List の要素型が失われるのを、匿名サブクラスで型情報を残して回避している。
    @Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true, isolation = Isolation.REPEATABLE_READ)
    public WebShellSessionSkills get(String tenantId, String actorId, String sessionId) {
        var session = sessions.requireReadableSession(tenantId, actorId, sessionId);
        if (session.workspace() == null
                || WorkspaceToolProfiles.READ.equals(session.toolProfile())) {
            return new WebShellSessionSkills(List.of());
        }
        var visible = new ArrayList<>(skills.effective(session).stream()
                .filter(skill -> !Boolean.FALSE.equals(skill.get("user_invocable")))
                .map(skill -> new WebShellSkill((String) skill.get("name"), (String) skill.get("description")))
                .toList());
        var installed = resources.installedSkills(session);
        if (installed.isPresent()) {
            visible.addAll(installed.get());
        } else {
            var initial = skills.initialSelection(tenantId, sessionId);
            if (initial != null) {
                List<Pin> pins = json.convertValue(initial.get("extensions"), new TypeReference<List<Pin>>() { });
                for (Pin pin : pins) {
                    var skill = packages.standaloneSkill(tenantId, session.workspace().getWorkspaceId(), pin);
                    if (skill != null && skill.userInvocable()) {
                        visible.add(new WebShellSkill(skill.name(), skill.description()));
                    }
                }
            }
        }
        if (visible.size() > 256 || visible.stream().anyMatch(skill -> skill.name().length() > 128 || skill.description().length() > 4096)) {
            throw new ManagedAgentException(409, "session_skills_unavailable", "The Skill catalog exceeds its supported limits.");
        }
        return new WebShellSessionSkills(List.copyOf(visible));
    }
}
