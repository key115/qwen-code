package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.AgentStateStore;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore.ContextCompressionState;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore.CwdChangeOutcome;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionLifecycleStore.TaskCancelOutcome;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorktreeFiles;
import com.alibaba.qwen.code.managedagent.harness.contracts.HarnessRules;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellApprovalChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellModelChangeResult;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionOptions;
import com.alibaba.qwen.code.managedagent.model.RequestDigests;
import com.alibaba.qwen.code.managedagent.model.SessionModelConfig;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.model.StoreModels.AcceptanceVerdict;
import com.alibaba.qwen.code.managedagent.model.StoreModels.Admission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.HarnessEvent;
import com.alibaba.qwen.code.managedagent.model.StoreModels.MaterializationResult;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationAdmission;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.OperationTarget;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ParkedOperation;
import com.alibaba.qwen.code.managedagent.model.StoreModels.ReplayWindow;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutation;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationCommand;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionMutationKind;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SyncRename;
import com.alibaba.qwen.code.managedagent.model.StoreModels.TurnRecord;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.context.annotation.Lazy;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.lang.Nullable;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;

// 【補足】このファイルの役割: Managed Agent の Session・ターン・操作（Operation）の状態を DB に保存する
// AgentStateStore インターフェースの JDBC 実装の「窓口（ファサード Facade）」。
// - 実処理はほぼすべて役割別のヘルパークラスへ委譲する（このクラス自体にロジックはほとんど無い）:
//     sessionAdmissions（Session 作成）/ sessionCommands（ターン投入・キャンセル・名前変更等）/
//     sessionPolicies（モデル・承認モード・MCP/拡張の可否）/ lifecycleOperations（Close/Archive/Delete 等）/
//     executionOperations（コンテキスト圧縮・cwd 変更・タスクキャンセル）/ turnExecution・turnHandOff・
//     actionParking（ターン実行のリースと状態遷移）/ messageProjection（メッセージ一覧の投影）/ eventJournal（イベント追記）。
// - それらの部品は ManagedStoreAssembly がまとめて組み立てる（private コンストラクタ参照）。
// - このクラスの重要な仕事は、各メソッドに Spring の @Transactional を付けて「トランザクション境界」を
//   定めること。委譲先の処理はすべてこの境界の中で実行される。
// 主な利用元: control-plane の ManagedAgentService / HarnessCoordinator / SessionLifecycleCoordinator など
// （AgentStateStore 型で注入される）。
// 親クラス ManagedAgentReadEntries は読み取り系メソッドを提供する。
@Repository
@Qualifier("managedAgentTransactionManager")
public class ManagedAgentStore extends ManagedAgentReadEntries implements AgentStateStore {
    private final AgentEventJournal eventJournal;
    private final AgentMessageProjection messageProjection;
    private final AgentSessionPolicies sessionPolicies;
    private final AgentSessionCommands sessionCommands;
    private final AgentSessionQueries sessionQueries;
    private final AgentLifecycleOperations lifecycleOperations;
    private final AgentSessionAdmissions sessionAdmissions;
    private final AgentTurnExecution turnExecution;
    private final AgentTurnHandOff turnHandOff;
    private final AgentActionParking actionParking;
    private final AgentExecutionOperations executionOperations;

    // 【補足】コンストラクタが複数あるのは、テスト等で一部の依存を省略して作れるようにするため（省略分は null）。
    // Spring が使うのは @Autowired の付いた最も引数の多いコンストラクタ。@Nullable の依存は、機能が無効な構成では
    // Bean が存在しなくてもよいことを示し、@Lazy は循環依存を避けるため実際に使うまで生成を遅らせる指定。
    public ManagedAgentStore(JdbcTemplate jdbc, ObjectMapper objectMapper, Clock clock,
            CommittedEventPublisher eventPublisher, JdbcManagedWorkspaceRegistry workspaces,
            ManagedAgentSettings properties, HarnessRules harnessRules) {
        this(jdbc, objectMapper, clock, eventPublisher, workspaces, properties, harnessRules,
                null, new JdbcManagedSessionSkills(jdbc, objectMapper, new RequestDigests(), null), null,
                null, null, null, null);
    }

    public ManagedAgentStore(JdbcTemplate jdbc, ObjectMapper objectMapper,
            Clock clock, CommittedEventPublisher eventPublisher,
            JdbcManagedWorkspaceRegistry workspaces, ManagedAgentSettings properties, HarnessRules harnessRules,
            WorktreeFiles worktreeFiles,
            JdbcManagedSessionSkills creationSkills,
            ExtensionPackages extensionPackages,
            JdbcWorkspaceLifecycleStore lifecycle, JdbcManagedAgentDefinitionStore definitions,
            JdbcSessionWorktreeStore sessionWorktrees,
            JdbcManagedExtensionRecordStore configRecords) {
        this(jdbc, objectMapper, clock, eventPublisher, workspaces, properties, harnessRules,
                worktreeFiles, creationSkills, extensionPackages, lifecycle, definitions,
                sessionWorktrees, configRecords, null, null);
    }

    public ManagedAgentStore(JdbcTemplate jdbc, ObjectMapper objectMapper,
            Clock clock, CommittedEventPublisher eventPublisher,
            JdbcManagedWorkspaceRegistry workspaces, ManagedAgentSettings properties, HarnessRules harnessRules,
            WorktreeFiles worktreeFiles,
            JdbcManagedSessionSkills creationSkills,
            ExtensionPackages extensionPackages,
            JdbcWorkspaceLifecycleStore lifecycle, JdbcManagedAgentDefinitionStore definitions,
            JdbcSessionWorktreeStore sessionWorktrees,
            JdbcManagedExtensionRecordStore configRecords, ManagedSessionModelConfigs modelConfigs) {
        this(jdbc, objectMapper, clock, eventPublisher, workspaces, properties, harnessRules,
                worktreeFiles, creationSkills, extensionPackages, lifecycle, definitions,
                sessionWorktrees, configRecords, modelConfigs, null);
    }

    @Autowired
    public ManagedAgentStore(@Qualifier("managedJdbcTemplate") JdbcTemplate jdbc, @Qualifier("managedAgentObjectMapper") ObjectMapper objectMapper,
            @Qualifier("managedAgentClock") Clock clock, CommittedEventPublisher eventPublisher,
            JdbcManagedWorkspaceRegistry workspaces, ManagedAgentSettings properties, HarnessRules harnessRules,
            WorktreeFiles worktreeFiles,
            JdbcManagedSessionSkills creationSkills,
            ExtensionPackages extensionPackages,
            @Nullable JdbcWorkspaceLifecycleStore lifecycle, @Nullable JdbcManagedAgentDefinitionStore definitions,
            @Nullable JdbcSessionWorktreeStore sessionWorktrees,
            @Lazy @Nullable JdbcManagedExtensionRecordStore configRecords, ManagedSessionModelConfigs modelConfigs,
            @Nullable JdbcJournalPacks journalPacks) {
        this(new ManagedStoreAssembly(jdbc, objectMapper, clock, eventPublisher, workspaces, properties, harnessRules,
                worktreeFiles, creationSkills, extensionPackages, lifecycle, definitions,
                sessionWorktrees, configRecords, modelConfigs, journalPacks));
    }

    private ManagedAgentStore(ManagedStoreAssembly assembly) {
        super(assembly.sessionCommands(), assembly.sessionQueries(), assembly.eventJournal(),
                assembly.messageProjection(), assembly.turnExecution(), assembly.turnHandOff());
        this.eventJournal = assembly.eventJournal();
        this.messageProjection = assembly.messageProjection();
        this.sessionPolicies = assembly.sessionPolicies();
        this.sessionCommands = assembly.sessionCommands();
        this.sessionQueries = assembly.sessionQueries();
        this.lifecycleOperations = assembly.lifecycleOperations();
        this.sessionAdmissions = assembly.sessionAdmissions();
        this.turnExecution = assembly.turnExecution();
        this.turnHandOff = assembly.turnHandOff();
        this.actionParking = assembly.actionParking();
        this.executionOperations = assembly.executionOperations();
    }

    // 【補足】ここから Session の作成・照会。insert*SessionCommand は冪等キー（idempotencyKey）と
    // リクエストダイジェストで重複作成を防ぐ「受け付け（Admission）」を返す。replay* / find*Replay は同じキーでの
    // 再送に対して前回の受け付け結果を返す。Child は親 Session から生成される子エージェント用 Session。
    @Override
    public JdbcSessionWorktreeStore.Descriptor findSessionWorktree(String tenantId, String sessionId) {
        return sessionQueries.findSessionWorktree(tenantId, sessionId);
    }

    @Override
    public Map<String, JdbcSessionWorktreeStore.Descriptor> findSessionWorktrees(String tenantId, List<String> sessionIds) {
        return sessionQueries.findSessionWorktrees(tenantId, sessionIds);
    }

    @Override
    @Transactional
    public Admission insertSessionCommand(String tenantId, String actorId,
            String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest) {
        return sessionAdmissions.insertSessionCommand(tenantId, actorId, operation, idempotencyKey, requestDigest, agentId, requestedRevision, title, input, payloadDigest, null, null);
    }

    @Override
    @Transactional
    public Admission insertSessionCommand(String tenantId, String actorId,
            String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest, SessionModelConfig modelConfig) {
        return sessionAdmissions.insertSessionCommand(tenantId, actorId, operation, idempotencyKey, requestDigest, agentId, requestedRevision, title, input, payloadDigest, modelConfig, null);
    }

    @Override
    @Transactional
    public Admission insertSessionCommand(String tenantId, String actorId,
            String operation, String idempotencyKey, String requestDigest,
            String agentId, String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest, SessionModelConfig modelConfig, String memoryStoreId) {
        return sessionAdmissions.insertSessionCommand(tenantId, actorId, operation, idempotencyKey,
                requestDigest, agentId, requestedRevision, title, input, payloadDigest, modelConfig, memoryStoreId);
    }

    @Override
    @Transactional
    public Admission insertWorkspaceSessionCommand(SessionCreationCommand command) {
        return sessionAdmissions.insertWorkspaceSessionCommand(command);
    }

    @Transactional
    public Admission insertInternalTeamLeadSessionCommand(String tenantId,
            String actorId, String idempotencyKey, String requestDigest,
            String title, WorkspaceSelection selection) {
        return sessionAdmissions.insertInternalTeamLeadSessionCommand(tenantId, actorId, idempotencyKey, requestDigest, title, selection);
    }

    @Override
    public Optional<Admission> findWorkspaceCreateReplay(String tenantId, String actorId, String idempotencyKey, String requestDigest) {
        return sessionAdmissions.findWorkspaceCreateReplay(tenantId, actorId, idempotencyKey, requestDigest);
    }

    @Override
    @Transactional
    public Admission replayWorkspaceSessionCommand(String tenantId, String actorId, String idempotencyKey, String requestDigest) {
        return sessionAdmissions.replayWorkspaceSessionCommand(tenantId, actorId, idempotencyKey, requestDigest);
    }

    @Override
    @Transactional
    public Admission insertChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage) {
        return sessionAdmissions.insertChildSessionCommand(tenantId, parentSessionId, idempotencyKey, requestDigest, title, input, payloadDigest, lineage);
    }

    @Override
    @Transactional
    public Admission insertChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage,
            String childCwdRelative) {
        return sessionAdmissions.insertChildSessionCommand(tenantId, parentSessionId, idempotencyKey, requestDigest, title, input, payloadDigest, lineage, childCwdRelative);
    }

    @Override
    public String findChildWorkspaceCwd(String tenantId, String parentSessionId, String childRunId) {
        return sessionQueries.findChildWorkspaceCwd(tenantId, parentSessionId, childRunId);
    }

    @Override
    @Transactional
    public Admission insertPublicChildSessionCommand(String tenantId, String parentSessionId,
            String idempotencyKey, String requestDigest, String title, List<Map<String, Object>> input,
            String payloadDigest, StoreModels.SessionLineage lineage, JsonNode snapshot) {
        return sessionAdmissions.insertPublicChildSessionCommand(tenantId, parentSessionId, idempotencyKey, requestDigest, title, input, payloadDigest, lineage, snapshot);
    }

    @Override
    @Transactional
    public Admission replayChildSessionCommand(String tenantId,
            String parentSessionId, String idempotencyKey,
            String requestDigest) {
        return sessionAdmissions.replayChildSessionCommand(tenantId, parentSessionId, idempotencyKey, requestDigest);
    }

    @Override
    public StoreModels.SessionLineage findChildLineage(String tenantId, String sessionId) {
        return sessionQueries.findChildLineage(tenantId, sessionId);
    }

    // 【補足】ここから Session の方針（ポリシー）判定。プランモードや MCP・拡張機能を使えるか等を判定する。
    // Propagation.MANDATORY のメソッドは「既に始まっているトランザクションの中でしか呼べない」指定で、
    // 呼び出し側のコミット処理（設定のコミット）と同じトランザクションで検査させるためのもの。
    @Override
    @Transactional
    public WebShellSessionOptions workspaceSessionOptions(
            String tenantId, String agentId) {
        return sessionPolicies.workspaceSessionOptions(tenantId, agentId);
    }

    @Override
    public boolean supportsPlanMode(SessionRecord session) {
        return sessionPolicies.supportsPlanMode(session);
    }

    @Override
    public boolean hasMcpServers(SessionRecord session) {
        return sessionPolicies.hasMcpServers(session);
    }

    @Override
    @Transactional
    public SessionRecord requireMcpManagement(String tenantId, String actorId, String sessionId, String operationId) {
        return sessionPolicies.requireMcpManagement(tenantId, actorId, sessionId, operationId);
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public void requireMcpSettingsCommit(String tenantId, String workspaceId, String sessionId) {
        sessionPolicies.requireMcpSettingsCommit(tenantId, workspaceId, sessionId);
    }

    @Override
    @Transactional
    public SessionRecord requireExtensionManagement(String tenantId, String actorId, String sessionId, String operationId, boolean mutation) {
        return sessionPolicies.requireExtensionManagement(tenantId, actorId, sessionId, operationId, mutation);
    }

    @Override
    public boolean canApplyExtensions(SessionRecord session) { return sessionPolicies.canApplyExtensions(session); }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public void requireConfigurationCommit(String tenantId, String workspaceId, String sessionId, JsonNode body) {
        sessionPolicies.requireConfigurationCommit(tenantId, workspaceId, sessionId, body);
    }

    // 【補足】ここから Session へのコマンド受け付け: ターン（ユーザー入力 1 回分）の投入、キャンセル、
    // 名前変更、Session の変更（begin → complete / abandon の 2 段階）、各種操作の開始。
    @Transactional
    public Admission insertTurnCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            List<Map<String, Object>> input, String payloadDigest) {
        return sessionCommands.insertTurnCommand(tenantId, operation, idempotencyKey, requestDigest, sessionId, input,
                payloadDigest, null);
    }

    @Transactional
    public Admission insertTurnCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            List<Map<String, Object>> input, String payloadDigest,
            String actorId) {
        return sessionCommands.insertTurnCommand(tenantId, operation, idempotencyKey, requestDigest, sessionId, input, payloadDigest, actorId);
    }

    @Transactional
    public Admission insertCancelCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId) {
        return sessionCommands.insertCancelCommand(tenantId, operation, idempotencyKey, requestDigest, sessionId,
                turnId, null);
    }

    @Transactional
    public Admission insertCancelCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String sessionId,
            String turnId, String actorId) {
        return sessionCommands.insertCancelCommand(tenantId, operation, idempotencyKey, requestDigest, sessionId, turnId, actorId);
    }

    @Override
    @Transactional
    public SyncRename settleRenameSync(String tenantId, String key, String digest, String sessionId, String title, String actorId) {
        return sessionCommands.settleRenameSync(tenantId, key, digest, sessionId, title, actorId);
    }

    @Transactional
    public SessionMutationCommand beginSessionMutation(String tenantId,
            String operation, String idempotencyKey, String requestDigest,
            String sessionId, SessionMutationKind kind) {
        return sessionCommands.beginSessionMutation(tenantId, operation, idempotencyKey, requestDigest, sessionId,
                kind, null);
    }

    @Transactional
    public SessionMutationCommand beginSessionMutation(String tenantId,
            String operation, String idempotencyKey, String requestDigest,
            String sessionId, SessionMutationKind kind, String actorId) {
        return sessionCommands.beginSessionMutation(tenantId, operation, idempotencyKey, requestDigest, sessionId, kind, actorId);
    }

    @Transactional
    public SessionRecord completeSessionMutation(String tenantId,
            String operation, String idempotencyKey, String sessionId,
            SessionMutationKind kind, String title, String harnessBootId) {
        return sessionCommands.completeSessionMutation(tenantId, operation, idempotencyKey, sessionId, kind, title, harnessBootId);
    }

    @Override
    @Transactional
    public void abandonSessionMutation(String tenantId, String operation, String idempotencyKey, String sessionId) {
        sessionCommands.abandonSessionMutation(tenantId, operation, idempotencyKey, sessionId);
    }

    @Override
    @Transactional
    public OperationAdmission beginOperation(String tenantId,
            String sessionId, OperationKind kind, String actorDigest,
            String idempotencyKey, String requestDigest) {
        return lifecycleOperations.beginOperation(tenantId, sessionId, kind, actorDigest, idempotencyKey, requestDigest);
    }

    @Override
    public boolean workspaceFilesEnabled() {
        return sessionPolicies.workspaceFilesEnabled();
    }

    @Override
    public boolean workspaceShellEnabled() {
        return sessionPolicies.workspaceShellEnabled();
    }

    @Override
    @Transactional
    public String creationToolProfile(String tenantId, String actorId,
            String agentId, String requestedRevision, String workspaceId) {
        return sessionAdmissions.creationToolProfile(tenantId, actorId, agentId, requestedRevision, workspaceId);
    }

    // 【補足】ここからライフサイクル操作（Close / Archive / Delete / Unarchive、子 Session の Close）の開始。
    // begin* は ma_operation に操作を登録して受け付け結果を返すだけで、実際の処理はバックグラウンドの
    // 配送ワーカーが後で行う（下の findDeliverableOperations → claimOperation → complete/fail/retry 参照）。
    @Override
    @Transactional
    public OperationAdmission beginWorkspaceClose(String tenantId, String sessionId, String actorId, String actorDigest, String key, String digest, boolean supported) {
        return lifecycleOperations.beginWorkspaceClose(tenantId, sessionId, actorId, actorDigest, key, digest, supported);
    }

    @Override
    @Transactional
    public OperationAdmission beginWorkspaceLifecycle(String tenantId, String sessionId, OperationKind kind, String actorId, String actorDigest, String key, String digest, boolean closeSupported) {
        return lifecycleOperations.beginWorkspaceLifecycle(tenantId, sessionId, kind, actorId, actorDigest, key, digest, closeSupported);
    }

    @Override
    @Transactional
    public OperationAdmission beginWorkspaceLifecycle(String tenantId, String sessionId, OperationKind kind, String actorId, String actorDigest, String key, String digest, boolean supported, int protocolVersion) {
        return lifecycleOperations.beginWorkspaceLifecycle(tenantId, sessionId, kind, actorId, actorDigest, key, digest, supported, protocolVersion);
    }

    @Override
    @Transactional
    public SessionMutation unarchiveWorkspaceSession(String tenantId, String sessionId, String actorId, String scopedKey, String requestDigest) {
        return lifecycleOperations.unarchiveWorkspaceSession(tenantId, sessionId, actorId, scopedKey, requestDigest);
    }

    // 【補足】エラーコード定数を委譲先 AgentSessionCommands から再公開している。
    // 【推測】分割前の名残。現時点で ManagedAgentStore.〜 としての参照は見当たらない。
    static final String SUBMIT_INPUT_UNCONFIRMED = AgentSessionCommands.SUBMIT_INPUT_UNCONFIRMED;

    static final String CANCEL_UNCONFIRMED = AgentSessionCommands.CANCEL_UNCONFIRMED;

    @Override
    @Transactional
    public OperationAdmission beginChildClose(String tenantId, String parentSessionId,
            String childSessionId, String childRunId, String actorDigest, String key,
            String digest, boolean supported) {
        return lifecycleOperations.beginChildClose(tenantId, parentSessionId, childSessionId, childRunId, actorDigest, key, digest, supported);
    }

    // 【補足】ここから実行系の操作: コンテキスト圧縮（会話履歴を要約してトークン数を減らす処理）、
    // 作業ディレクトリ（cwd）変更、タスクキャンセル、承認待ちで保留（parked）された操作の決着。
    // どれも「操作を登録 → ワーカーが claim（リース取得）→ 実行 → settle/fail で決着」という同じ流れ。
    @Override
    @Transactional
    public OperationAdmission beginContextCompression(String tenantId, String sessionId,
            String actorId, String actorDigest, String key, String digest,
            long expectedCompactionRevision, boolean supported) {
        return executionOperations.beginContextCompression(tenantId, sessionId, actorId, actorDigest, key, digest, expectedCompactionRevision, supported);
    }

    @Override
    public ContextCompressionState contextCompressionState(String tenantId, String sessionId) {
        return executionOperations.contextCompressionState(tenantId, sessionId);
    }

    @Override
    public Map<String, ContextCompressionState> contextCompressionStates(String tenantId, List<String> sessionIds) {
        return executionOperations.contextCompressionStates(tenantId, sessionIds);
    }

    @Override
    public Map<String, Object> contextCompressionRequest(String tenantId, String sessionId, String operationId) {
        return executionOperations.contextCompressionRequest(tenantId, sessionId, operationId);
    }

    @Override
    public List<OperationTarget> findContextCompressions(int limit) {
        return executionOperations.findContextCompressions(limit);
    }

    @Override
    @Transactional
    public Optional<OperationRecord> claimContextCompression(String tenantId, String sessionId, String operationId, String owner, Duration duration) {
        return executionOperations.claimContextCompression(tenantId, sessionId, operationId, owner, duration);
    }

    @Override
    public void requireContextCompressionCommit(String tenantId, String sessionId, String operationId) {
        executionOperations.requireContextCompressionCommit(tenantId, sessionId, operationId);
    }

    @Override
    @Transactional
    public boolean markContextCompressionSubmitted(OperationRecord operation, String owner) {
        return executionOperations.markContextCompressionSubmitted(operation, owner);
    }

    @Override
    @Transactional
    public boolean settleContextCompression(OperationRecord operation, String owner, String outcome, Long revision, String failureCode) {
        return executionOperations.settleContextCompression(operation, owner, outcome, revision, failureCode);
    }

    @Override
    @Transactional
    public void retryContextCompressionPreparation(OperationRecord operation, String owner, long retryAt) {
        executionOperations.retryContextCompressionPreparation(operation, owner, retryAt);
    }

    @Override
    @Transactional
    public void awaitContextCompression(OperationRecord operation, String owner, boolean acceptanceKnown, String failureCode, long retryAt) {
        executionOperations.awaitContextCompression(operation, owner, acceptanceKnown, failureCode, retryAt);
    }

    @Override
    @Transactional
    public CwdChangeOutcome completeCwdChangeOperation(String tenantId,
            String sessionId, String operationId, String owner,
            long claimGeneration) {
        return executionOperations.completeCwdChangeOperation(tenantId, sessionId, operationId, owner, claimGeneration);
    }

    @Override
    @Transactional
    public boolean failCwdChangeOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            String failureCode) {
        return executionOperations.failCwdChangeOperation(tenantId, sessionId, operationId, owner, claimGeneration, failureCode);
    }

    @Override
    @Transactional
    public OperationAdmission beginTaskCancelOperation(String tenantId,
            String sessionId, String taskId, String actorDigest,
            String idempotencyKey, String requestDigest) {
        return executionOperations.beginTaskCancelOperation(tenantId, sessionId, taskId, actorDigest, idempotencyKey, requestDigest);
    }

    @Override
    public List<OperationTarget> findDeliverableTaskCancels(int limit) {
        return executionOperations.findDeliverableTaskCancels(limit);
    }

    @Override
    public List<ParkedOperation> findParkedOperations(int limit) {
        return executionOperations.findParkedOperations(limit);
    }

    @Override
    @Transactional
    public boolean settleParkedOperation(ParkedOperation parked, AcceptanceVerdict verdict, long retryAt) {
        return executionOperations.settleParkedOperation(parked, verdict, retryAt);
    }

    @Override
    public AcceptanceVerdict turnInputAcceptance(String tenantId, String sessionId, String operationId) {
        return executionOperations.turnInputAcceptance(tenantId, sessionId, operationId);
    }

    @Override
    @Transactional
    public boolean settleTaskCancel(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            TaskCancelOutcome outcome, long retryAt) {
        return executionOperations.settleTaskCancel(tenantId, sessionId, operationId, owner, claimGeneration, outcome, retryAt);
    }

    // 【補足】ここからライフサイクル操作の配送ワーカー用 API。claimOperation でリース（所有者 + 世代 + 期限）を取り、
    // 処理後に completeOperation / failOperation / retryOperation / blockLifecycleOperation で決着させる。
    // owner と claimGeneration を毎回渡すのは、リースを失った古いワーカーの更新を無効にする（フェンシング）ため。
    @Override
    public Optional<OperationRecord> findOperation(String tenantId, String sessionId, String operationId) {
        return lifecycleOperations.findOperation(tenantId, sessionId, operationId);
    }

    @Override
    public List<OperationTarget> findDeliverableOperations(long now, int limit) {
        return lifecycleOperations.findDeliverableOperations(now, limit);
    }

    @Override
    @Transactional
    public Optional<OperationRecord> claimOperation(String tenantId,
            String sessionId, String operationId, String owner,
            Duration leaseDuration) {
        return lifecycleOperations.claimOperation(tenantId, sessionId, operationId, owner, leaseDuration);
    }

    @Override
    @Transactional
    public boolean completeOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            boolean harnessConfirmed) {
        return lifecycleOperations.completeOperation(tenantId, sessionId, operationId, owner, claimGeneration, harnessConfirmed);
    }

    @Override
    @Transactional
    public boolean failOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            String failureCode) {
        return lifecycleOperations.failOperation(tenantId, sessionId, operationId, owner, claimGeneration, failureCode);
    }

    @Override
    @Transactional
    public boolean renewLifecycleOperation(String tenantId, String sessionId, String operationId, String owner, long generation, Duration duration) {
        return lifecycleOperations.renewLifecycleOperation(tenantId, sessionId, operationId, owner, generation, duration);
    }

    @Override
    @Transactional
    public void blockLifecycleOperation(String tenantId, String sessionId, String operationId, String owner, long generation, String failureCode, long availableAt) {
        lifecycleOperations.blockLifecycleOperation(tenantId, sessionId, operationId, owner, generation, failureCode,
                availableAt, false);
    }

    @Override
    @Transactional
    public void blockLifecycleOperation(String tenantId, String sessionId, String operationId,
            String owner, long generation, String failureCode, long availableAt,
            boolean budgetExempt) {
        lifecycleOperations.blockLifecycleOperation(tenantId, sessionId, operationId, owner, generation, failureCode, availableAt, budgetExempt);
    }

    @Override
    @Transactional
    public void retryOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            long availableAt) {
        lifecycleOperations.retryOperation(tenantId, sessionId, operationId, owner,
                claimGeneration, availableAt, false);
    }

    @Override
    @Transactional
    public void retryOperation(String tenantId, String sessionId,
            String operationId, String owner, long claimGeneration,
            long availableAt, boolean budgetExempt) {
        lifecycleOperations.retryOperation(tenantId, sessionId, operationId, owner, claimGeneration, availableAt, budgetExempt);
    }

    @Override
    @Transactional
    public void markOperationAnswered(String tenantId, String sessionId, String operationId, String owner, long claimGeneration) {
        lifecycleOperations.markOperationAnswered(tenantId, sessionId, operationId, owner, claimGeneration);
    }

    // 【補足】Web Shell からの Session 設定変更（使用モデル・承認モード・権限ルール・プランモード）。
    // expectedRevision による楽観的排他で、同時に別の変更が入っていれば衝突として扱う。
    // changeSessionApproval の多数のオーバーロードは、後から追加された引数をデフォルト値で補う互換用。
    @Override
    @Transactional
    public WebShellModelChangeResult changeSessionModel(String tenantId, String actorId,
            String sessionId, String key, String digest, String modelId, long expectedRevision,
            boolean supported) {
        return sessionPolicies.changeSessionModel(tenantId, actorId, sessionId, key, digest, modelId, expectedRevision, supported);
    }

    @Override
    @Transactional
    public WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported) {
        return sessionPolicies.changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision,
                supported, agentDefinitionSupported, null, false, false, null, false, false);
    }

    @Override
    @Transactional
    public WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported, Boolean requestedPlanMode, boolean planModeSupported) {
        return sessionPolicies.changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision,
                supported, agentDefinitionSupported, requestedPlanMode, planModeSupported, false, null, false, false);
    }

    @Override
    @Transactional
    public WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported, Boolean requestedPlanMode, boolean planModeSupported,
            boolean liveSupported) {
        return sessionPolicies.changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision,
                supported, agentDefinitionSupported, requestedPlanMode, planModeSupported, liveSupported,
                null, false, false);
    }

    @Override
    @Transactional
    public WebShellApprovalChangeResult changeSessionApproval(String tenantId, String actorId,
            String sessionId, String key, String digest, String mode, long expectedRevision,
            boolean supported, boolean agentDefinitionSupported, Boolean requestedPlanMode, boolean planModeSupported,
            boolean liveSupported, Map<String, List<String>> requestedRules, boolean rulesSupported, boolean autoSupported) {
        return sessionPolicies.changeSessionApproval(tenantId, actorId, sessionId, key, digest, mode, expectedRevision, supported, agentDefinitionSupported, requestedPlanMode, planModeSupported, liveSupported, requestedRules, rulesSupported, autoSupported);
    }

    // 【補足】ここからメッセージ投影（イベントからチャット表示用メッセージを組み立てたもの）の読み書き。
    // findMessagePage は読み取り専用・REPEATABLE READ で、1 ページ内の複数クエリが同じスナップショットを見るようにする
    // （途中で新しいイベントが入ってもページ内容がずれない）。materializeNextBatch はイベントを少しずつ
    // メッセージへ変換（実体化）するバッチ処理、advanceReplayFloor は再生可能な最小シーケンスを進める。
    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true,
            isolation = Isolation.REPEATABLE_READ)
    public StoreModels.MessagePage findMessagePage(String tenantId, String sessionId, String cursor, int limit, boolean backward) {
        return messageProjection.findMessagePage(tenantId, sessionId, cursor, limit, backward, 0);
    }

    @Override
    @Transactional(transactionManager = "managedAgentTransactionManager", readOnly = true,
            isolation = Isolation.REPEATABLE_READ)
    public StoreModels.MessagePage findMessagePage(String tenantId, String sessionId, String cursor, int limit, boolean backward, long afterSequence) {
        return messageProjection.findMessagePage(tenantId, sessionId, cursor, limit, backward, afterSequence);
    }

    @Transactional
    public ReplayWindow advanceReplayFloor(String tenantId, String sessionId, long floorSequence) {
        return messageProjection.advanceReplayFloor(tenantId, sessionId, floorSequence);
    }

    @Transactional
    public MaterializationResult materializeNextBatch(String tenantId, String sessionId, int limit) {
        return messageProjection.materializeNextBatch(tenantId, sessionId, limit);
    }

    @Override
    @Transactional
    public void deferMaterializationTarget(String tenantId, String sessionId) {
        messageProjection.deferMaterializationTarget(tenantId, sessionId);
    }

    // 【補足】ここからターン実行（エージェントが 1 回のユーザー入力を処理する単位）の状態管理。
    // 実行ワーカーが claimTurn でリースを取り、renewTurn で延長しながら、ハーネス（実行ランタイム）への
    // 結び付け（bindHarness）・投入（markSubmissionAttempted）・受理記録（recordAdmission*）・
    // イベント記録（recordHarnessEvents）を行い、最後に失敗・キャンセル・復旧待ち等へ遷移させる。
    // park* はランタイム復旧待ちやユーザーの承認（Action）待ちでターンを一時停止させる。
    @Transactional
    public Optional<TurnRecord> claimTurn(String tenantId, String sessionId, String turnId, String owner, Duration leaseDuration) {
        return turnExecution.claimTurn(tenantId, sessionId, turnId, owner, leaseDuration);
    }

    @Transactional
    public boolean renewTurn(String tenantId, String sessionId, String turnId, String owner, Duration leaseDuration) {
        return turnExecution.renewTurn(tenantId, sessionId, turnId, owner, leaseDuration);
    }

    @Transactional
    public void releaseTurnLease(String tenantId, String sessionId, String turnId, String owner) {
        turnExecution.releaseTurnLease(tenantId, sessionId, turnId, owner);
    }

    @Override
    @Transactional
    public boolean markTurnRecoveryBlocked(String tenantId,
            String sessionId, String turnId, String owner,
            String errorCode, String errorMessage) {
        return turnExecution.markTurnRecoveryBlocked(tenantId, sessionId, turnId, owner, errorCode, errorMessage);
    }

    @Override
    @Transactional
    public boolean markTurnFailureRecovery(String tenantId, String sessionId, String turnId, String owner, String message) {
        return turnExecution.markTurnFailureRecovery(tenantId, sessionId, turnId, owner, message);
    }

    @Override
    @Transactional
    public boolean requestRecoveryRecheck(String tenantId, String sessionId, String turnId) {
        return turnExecution.requestRecoveryRecheck(tenantId, sessionId, turnId);
    }

    @Override
    @Transactional
    public boolean parkTurnForRuntimeRecovery(String tenantId,
            String sessionId, String turnId, String owner, String message,
            long retryAfter) {
        return turnExecution.parkTurnForRuntimeRecovery(tenantId, sessionId, turnId, owner, message, retryAfter);
    }

    @Override
    @Transactional
    public boolean parkTurnForAction(String tenantId, String sessionId,
            String turnId, String owner) {
        return actionParking.parkTurnForAction(tenantId, sessionId, turnId, owner);
    }

    @Override
    @Transactional
    public void deferTurnRetry(String tenantId, String sessionId, String turnId, String owner, long retryAfter) {
        turnExecution.deferTurnRetry(tenantId, sessionId, turnId, owner, retryAfter);
    }

    @Transactional
    public void scheduleTurnRetry(String tenantId, String sessionId,
            String turnId, String owner, long retryAfter,
            boolean budgetExempt) {
        turnExecution.scheduleTurnRetry(tenantId, sessionId, turnId, owner, retryAfter, budgetExempt);
    }

    @Transactional
    public boolean bindHarness(String tenantId, String sessionId, String turnId, String owner, String harnessBootId) {
        return turnExecution.bindHarness(tenantId, sessionId, turnId, owner, harnessBootId);
    }

    @Transactional
    public void bindSessionHarness(String tenantId, String sessionId, String harnessBootId) {
        sessionCommands.bindSessionHarness(tenantId, sessionId, harnessBootId);
    }

    @Transactional
    public boolean bindRecoveredHarness(String tenantId, String sessionId,
            String turnId, String owner, String expectedHarnessBootId,
            String harnessBootId) {
        return turnExecution.bindRecoveredHarness(tenantId, sessionId, turnId, owner, expectedHarnessBootId, harnessBootId);
    }

    @Transactional
    public void markSubmissionAttempted(String tenantId, String sessionId, String turnId, String owner) {
        turnExecution.markSubmissionAttempted(tenantId, sessionId, turnId, owner);
    }

    @Transactional
    public boolean withdrawSubmissionAttempted(String tenantId, String sessionId, String turnId, String owner) {
        return turnExecution.withdrawSubmissionAttempted(tenantId, sessionId, turnId, owner);
    }

    @Transactional
    public void recordAdmission(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long lastEventId) {
        turnExecution.recordAdmission(tenantId, sessionId, turnId, owner, eventEpoch, lastEventId);
    }

    @Override
    @Transactional
    public boolean recordAdmissionHandOff(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch, long lastEventId,
            String harnessOwner, Duration leaseDuration) {
        return turnHandOff.recordAdmissionHandOff(tenantId, sessionId, turnId, owner,
                eventEpoch, lastEventId, harnessOwner, leaseDuration);
    }

    @Override
    @Transactional
    public boolean recordStreamHandOff(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch, String harnessOwner,
            Duration leaseDuration) {
        return turnHandOff.recordStreamHandOff(tenantId, sessionId, turnId, owner, eventEpoch,
                harnessOwner, leaseDuration);
    }

    @Override
    @Transactional
    public boolean paceHeldCancel(String tenantId, String sessionId, String turnId, Duration pace) {
        return turnHandOff.paceHeldCancel(tenantId, sessionId, turnId, pace);
    }

    @Transactional
    public void recordRecoveryAdmission(String tenantId, String sessionId,
            String turnId, String owner, String expectedTurnEventEpoch,
            String expectedSessionEventEpoch, String eventEpoch,
            long lastEventId) {
        turnExecution.recordRecoveryAdmission(tenantId, sessionId, turnId, owner, expectedTurnEventEpoch, expectedSessionEventEpoch, eventEpoch, lastEventId);
    }

    @Transactional
    public void retractContinuationOutput(String tenantId, String sessionId,
            String turnId, String owner, String harnessBootId,
            String eventEpoch) {
        turnExecution.retractContinuationOutput(tenantId, sessionId, turnId, owner, harnessBootId, eventEpoch);
    }

    @Transactional
    public void retractHarnessTurnOutput(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long fromSourceId, long retractionSourceId) {
        turnExecution.retractHarnessTurnOutput(tenantId, sessionId, turnId, owner, eventEpoch, fromSourceId,
                retractionSourceId, null, null, null);
    }

    @Transactional
    public void retractHarnessTurnOutput(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            long fromSourceId, long retractionSourceId, String sourceBootId,
            String sourceEventEpoch, Long throughSourceId) {
        turnExecution.retractHarnessTurnOutput(tenantId, sessionId, turnId, owner, eventEpoch, fromSourceId, retractionSourceId, sourceBootId, sourceEventEpoch, throughSourceId);
    }

    @Transactional
    public void recordHarnessEvents(String tenantId, String sessionId,
            String turnId, String owner, String eventEpoch,
            List<HarnessEvent> events) {
        turnExecution.recordHarnessEvents(tenantId, sessionId, turnId, owner, eventEpoch, events);
    }

    @Override
    @Transactional
    public boolean cancelUnadmittedTurn(String tenantId, String sessionId, String turnId, String owner) {
        return turnExecution.cancelUnadmittedTurn(tenantId, sessionId, turnId, owner);
    }

    @Transactional
    public void cancelBeforeAdmission(String tenantId, String sessionId, String turnId, String owner) {
        turnExecution.cancelBeforeAdmission(tenantId, sessionId, turnId, owner);
    }

    @Transactional
    public void failTurn(String tenantId, String sessionId, String turnId, String owner, String code, String message) {
        turnExecution.failTurn(tenantId, sessionId, turnId, owner, code, message);
    }

    @Transactional
    public void failWorktreeInitialTurns(String tenantId, String sessionId, String code) {
        turnExecution.failWorktreeInitialTurns(tenantId, sessionId, code);
    }

    @Transactional
    public boolean failRecoveryBlockedTurn(String tenantId, String sessionId, String turnId, String owner, String message) {
        return turnExecution.failRecoveryBlockedTurn(tenantId, sessionId, turnId, owner, message);
    }

    @Transactional
    public void appendPublicEventIfAbsent(String tenantId, String sessionId,
            String turnId, String type, Map<String, Object> data,
            boolean terminal, String sourceKey) {
        eventJournal.appendPublicEventIfAbsent(tenantId, sessionId, turnId, type, data, terminal, sourceKey);
    }

    @Transactional
    public void appendLiveSessionEventIfAbsent(String tenantId,
            String sessionId, String type, Map<String, Object> data,
            String sourceKey) {
        eventJournal.appendLiveSessionEventIfAbsent(tenantId, sessionId, type, data, sourceKey);
    }

    // 【補足】ResultSet の行からワークスペースのコンテキストバインディングを読む static ユーティリティ（実体は AgentStoreRows）。
    public static ContextBinding readBinding(ResultSet result)
            throws SQLException {
        return AgentStoreRows.readBinding(result);
    }

    // 【補足】インターフェースの default メソッド（AgentStateStore.super.xxx で呼ぶ Java 8+ の構文）をそのまま使いつつ、
    // @Transactional を付けるためだけにオーバーライドしている（default メソッドにはトランザクション境界が付かないため）。
    @Override
    @Transactional
    public Admission insertSessionCommand(String tenantId, String operation,
            String idempotencyKey, String requestDigest, String agentId,
            String requestedRevision, String title,
            List<Map<String, Object>> input, String payloadDigest) {
        return AgentStateStore.super.insertSessionCommand(tenantId, operation, idempotencyKey, requestDigest, agentId, requestedRevision, title, input, payloadDigest);
    }
}
