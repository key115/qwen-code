package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.artifact.ManagedToolDetailsService;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolResultRequest;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import jakarta.validation.Valid;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

// 【補足】このファイルの役割: Web Shell の画面で、特定のツール呼び出し（itemId）の詳細
// （入力引数や結果など）を表示するための API。実処理は artifact/ManagedToolDetailsService。
// 利用者固有の内容なので Cache-Control: private, no-store で返す。
@RestController
public class ManagedToolDetailsController {
    private final ManagedToolDetailsService service;

    public ManagedToolDetailsController(ManagedToolDetailsService service) {
        this.service = service;
    }

    @PostMapping("/api/agent/web-shell/v1/tool-details/get")
    public ResponseEntity<WebShellToolDetails> get(TenantContext tenant,
            @Valid @RequestBody WebShellToolResultRequest request) {
        return ResponseEntity.ok().header("Cache-Control", "private, no-store")
                .body(service.get(tenant, request.sessionId(), request.itemId()));
    }
}
