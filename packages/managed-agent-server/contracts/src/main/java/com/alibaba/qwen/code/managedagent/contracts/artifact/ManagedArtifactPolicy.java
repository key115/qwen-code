package com.alibaba.qwen.code.managedagent.contracts.artifact;

public interface ManagedArtifactPolicy {
    /** A stable configuration fingerprint that changes whenever a policy decision changes. （ポリシーの判定が変わるたびに変化し、それ以外では安定している設定のフィンガープリント。） */
    public String version();

    public boolean publishOriginal(String tenantId, String workspaceId,
            String sessionId);

    public boolean publishPreview(String tenantId, String workspaceId,
            String sessionId);

    public boolean readOriginal(String tenantId, String actorId, String workspaceId,
            String sessionId);
}
