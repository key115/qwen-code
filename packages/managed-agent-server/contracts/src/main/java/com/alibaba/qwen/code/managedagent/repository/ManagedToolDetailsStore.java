package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails;

// 【補足】このファイルの役割: Web Shell の画面で、会話中のツール呼び出し 1 件（itemId）の詳細
// （引数や結果の全文など）を読み出すストアの契約。実装は persistence の JdbcManagedToolDetailsStore。
public interface ManagedToolDetailsStore {
    public WebShellToolDetails read(String tenant, String workspace,
            String session, String itemId);
}
