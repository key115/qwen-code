package com.alibaba.qwen.code.managedagent.harness;

import com.alibaba.qwen.code.daemon.HostedPermissionRules;
import com.alibaba.qwen.code.daemon.SubmitHarnessTurn;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;

import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: contracts 側の HarnessRules（Harness と共有すべき計算規則）を、
// Harness SDK の実装に委譲して提供する。Harness 側と全く同じ規則で計算しないと、
// ダイジェスト不一致などで要求が拒否されるため、自前で実装せず SDK を使う。
// - payloadDigest: ターン入力（プロンプト）のダイジェスト。同じ送信の再試行を識別する冪等性キーに使う【推測】
// - permissionRules / nonEmptyPermissionRules: 権限ルール（ツールの許可・拒否リスト）の正規化コピー
// 生成元: server/.../config/HarnessConfiguration。
public final class SdkHarnessRules implements HarnessRules {
    @Override
    public String payloadDigest(List<Map<String, Object>> input) {
        return SubmitHarnessTurn.computePayloadDigest(input);
    }

    @Override
    public Map<String, List<String>> permissionRules(Map<?, ?> rules) {
        return HostedPermissionRules.copyOf(rules);
    }

    @Override
    public Map<String, List<String>> nonEmptyPermissionRules(Map<String, List<String>> rules) {
        return HostedPermissionRules.nonEmpty(rules);
    }
}
