package com.alibaba.qwen.code.managedagent.contracts.automation;

import com.alibaba.qwen.code.managedagent.model.ApiModels.AutomationDefinitionRequest;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

/**
 * Request bodies of the internal Session-scoped automation routes. Each carries
 * the writer binding (workspaceId/writerId/writerGeneration) the store channel
 * already uses, so the route can authorize the exact Session before delegating
 * to the automation service as the Session's creator.
 *
 * 日本語
 * Session 単位の内部オートメーションルートのリクエスト本文。ストア用チャネルと同じ書き手の
 * 紐付け（workspaceId/writerId/writerGeneration）を各本文に含める。
 * ルートは対象 Session の権限を検証してから、その Session の作成者としてオートメーションサービスへ委譲する。
 */
public final class AutomationSessionModels {
    private AutomationSessionModels() {
    }

    public record Binding(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 512) String writerId,
            @Min(1) @Max(9007199254740991L) long writerGeneration) {
    }

    public record Create(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 512) String writerId,
            @Min(1) @Max(9007199254740991L) long writerGeneration,
            AutomationDefinitionRequest definition) {
    }

    public record ListRequest(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 512) String writerId,
            @Min(1) @Max(9007199254740991L) long writerGeneration,
            String cursor, Integer limit) {
    }

    public record Retire(
            @NotBlank @Size(max = 512) String workspaceId,
            @NotBlank @Size(max = 512) String writerId,
            @Min(1) @Max(9007199254740991L) long writerGeneration,
            @NotBlank String automationId) {
    }
}
