package com.alibaba.qwen.code.runtimebroker.provisioning.local;

import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.host.RuntimeStateFiles;
import com.alibaba.qwen.code.runtimebroker.spi.OperatorRuntimeRecovery;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory;
import org.apache.commons.lang3.StringUtils;

import java.io.IOException;
import java.nio.file.FileSystems;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.UserPrincipal;
import java.nio.file.attribute.UserPrincipalNotFoundException;
import java.util.List;
import java.util.Set;

// 【補足】このファイルの役割: 「local-process」プロバイダーのファクトリー。
// セッションごとの Qwen Code ワーカー（`node <CLI エントリー> managed-runtime-worker`）を
// このサーバーと同じホスト上の子プロセスとして起動する方式（LocalProcessRuntimeProvisioner）を組み立てる。
// - META-INF/services 経由で ServiceLoader に検出され、server 側の RuntimeProviderRegistry から
//   validate() → create() の順で呼ばれる。preflight() は起動前診断（ManagedAgentPreflight）で使われる。
// - createForMaintenance() はサーバー停止中の保守コマンド（WorkspaceRecoveryCommand、
//   WorkspaceMigrationMain など）から呼ばれ、ワーカーを起動しないまま永続状態だけを操作する。
// - 「durable」モードではワーカーの状態をディスクに残し、サーバー再起動後に復旧できる。
public final class LocalRuntimeProviderFactory implements RuntimeProviderFactory {
    @Override
    public Set<String> kinds() {
        return Set.of(LocalProcessRuntimeProvisioner.KIND);
    }

    // 【補足】必須設定（状態ディレクトリ、node 実行ファイル、ワーカーのエントリーファイル）の有無と、
    // このプロバイダーで使えない設定（追加の環境変数）を検査する。
    @Override
    public void validate(ManagedAgentSettings settings) {
        var broker = settings.getRuntimeBroker();
        require(broker.getStateDirectory(), "Runtime Broker state directory");
        require(broker.getNodeExecutable(), "Node.js executable");
        require(broker.getWorkerEntry(), "Runtime worker entry");
        if (!broker.getEnvironment().isEmpty()) {
            throw new IllegalStateException("Merged local Runtime provisioner does not accept extra environment");
        }
        if (settings.getManagedExtensions().isEnabled()) {
            String directory = settings.getManagedExtensions().getCacheDirectory();
            if (directory == null || !Path.of(directory).isAbsolute()) {
                throw new IllegalArgumentException("Extension cache must be absolute");
            }
        }
    }

    // 【補足】ワーカー起動コマンドと状態ディレクトリを決め、プロビジョナーを生成する。
    // durable モードなら状態ディレクトリがワークスペースの中に無いことを確認する
    // （ワーカーがファイルを編集できる場所に復旧用の状態を置くと、改ざんされ得るため）。
    // 生成後の追加設定で失敗した場合は、作りかけのプロビジョナーを close() してから例外を投げ直す。
    @Override
    public RuntimeProvisioner create(ManagedAgentSettings settings, RuntimeTransport transport,
            RuntimeProviderDependencies dependencies) {
        validate(settings);
        var broker = settings.getRuntimeBroker();
        List<String> command = List.of(Path.of(broker.getNodeExecutable()).toAbsolutePath().toString(),
                Path.of(broker.getWorkerEntry()).toAbsolutePath().toString(), "managed-runtime-worker");
        Path stateDirectory = Path.of(broker.getStateDirectory()).toAbsolutePath().normalize();
        if (broker.isDurableLocalProcess()) {
            requireRecoveryDirectoryOutsideWorkspaces(broker, stateDirectory);
        } else if (!canCreateDirectory(stateDirectory)) {
            // Refuse at wiring time, without creating anything, so a state
            // path that can never hold the directory is diagnosed here with
            // its path instead of at every later provision.
            //
            // 日本語
            // ディレクトリを作ること自体が不可能な状態パスは、
            // リソースを何も作らず構成時に拒否する。
            // 以後のプロビジョニングごとに失敗する前に、該当パスを示して診断できる。
            throw new IllegalStateException(
                    "Runtime Broker state directory is unavailable: " + stateDirectory);
        }
        LocalProcessRuntimeProvisioner provider = broker.isDurableLocalProcess()
                ? LocalProcessRuntimeProvisioner.durable(command, stateDirectory, http(transport),
                        broker.isTrustedLocalRebootRecovery())
                : new LocalProcessRuntimeProvisioner(command, stateDirectory, http(transport));
        try {
            if (settings.getManagedExtensions().isEnabled()) {
                provider.withManagedExtensionCacheDirectory(settings.getManagedExtensions().getCacheDirectory(),
                        settings.getManagedExtensions().getCgroupRoot());
            }
            return provider;
        } catch (RuntimeException | Error error) {
            provider.close();
            throw error;
        }
    }

    // 【補足】オフライン保守用。"maintenance-never-starts-worker" というダミーのコマンドを渡し、
    // 実際のワーカーを起動しないことを明示している。既存の状態ディレクトリが正しいことも先に検証する。
    @Override
    public OperatorRuntimeRecovery createForMaintenance(ManagedAgentSettings.RuntimeBroker settings,
            RuntimeTransport transport) {
        if (!settings.isDurableLocalProcess() || !kinds().contains(settings.getProvisioner())) {
            throw new IllegalStateException("Offline recovery requires durable local-process provisioning");
        }
        Path stateDirectory = Path.of(settings.getStateDirectory()).toAbsolutePath().normalize();
        try {
            RuntimeStateFiles.validateDirectory(stateDirectory);
        } catch (IOException error) {
            throw new IllegalStateException("Original Runtime state directory is unavailable", error);
        }
        return LocalProcessRuntimeProvisioner.durable(List.of("maintenance-never-starts-worker"),
                stateDirectory, http(transport),
                settings.isTrustedLocalRebootRecovery());
    }

    // 【補足】ワーカーがこのホストのファイルシステム上のワークスペースを直接使うことを示す。
    // ManagedAgentPreflight がワークスペース関連の検査を行うかどうかの判断に使う。
    @Override
    public boolean usesLocalWorkspace() {
        return true;
    }

    // 【補足】起動前診断: 状態ディレクトリ・node 実行ファイル・ワーカーのエントリーファイルを検査する。
    @Override
    public List<Check> preflight(ManagedAgentSettings settings) {
        var broker = settings.getRuntimeBroker();
        return List.of(directoryCheck("broker-state", broker.getStateDirectory(),
                        broker.isDurableLocalProcess(), broker, settings.getServiceUser()),
                executableCheck("node", broker.getNodeExecutable()),
                readableCheck("worker-entry", broker.getWorkerEntry()));
    }

    // 【補足】ローカルワーカーとの通信には共有の HTTP トランスポートが必要。
    // `transport instanceof HttpRuntimeTransport http` は Java 16 以降のパターンマッチング（型チェックとキャストを同時に行う）。
    private static HttpRuntimeTransport http(RuntimeTransport transport) {
        if (transport instanceof HttpRuntimeTransport http) {
            return http;
        }
        throw new IllegalArgumentException("Local Runtime requires the shared HTTP transport");
    }

    private static void require(String value, String name) {
        if (StringUtils.isBlank(value)) {
            throw new IllegalStateException(name + " is required");
        }
    }

    // 【補足】directory がまだ無くても作成可能かを、存在する最も近い祖先ディレクトリの権限で判定する。
    private static boolean canCreateDirectory(Path directory) {
        Path existing = directory.toAbsolutePath().normalize();
        // NOFOLLOW_LINKS: a dangling symlink is not an absent path —
        // createDirectories can never create through it. Creating a child
        // needs write and search on the nearest existing ancestor.
        //
        // 日本語
        // NOFOLLOW_LINKS を使う。リンク先が消えているシンボリックリンクは
        // 「パスが存在しない」状態とは異なり、createDirectories はそこを
        // 通して作成できない。子の作成には最も近い既存の祖先で書き込み権限と検索権限が必要である。
        while (existing != null && !Files.exists(existing, LinkOption.NOFOLLOW_LINKS)) {
            existing = existing.getParent();
        }
        return existing != null && Files.isDirectory(existing)
                && Files.isWritable(existing) && Files.isExecutable(existing);
    }

    // 【補足】復旧用の状態ディレクトリが、作業ディレクトリ（workspace-cwd）、ワークスペース作成ルート、
    // 各マウントのルートのいずれの配下にも無いことを、実パス（toRealPath でシンボリックリンク解決済み）で確認する。
    private static void requireRecoveryDirectoryOutsideWorkspaces(ManagedAgentSettings.RuntimeBroker broker,
            Path directory) {
        try {
            Path candidate = Files.exists(directory) ? directory.toRealPath()
                    : directory.getParent().toRealPath().resolve(directory.getFileName());
            // A blank `workspace-cwd` means "no Workspace cwd configured", as it
            // does in ManagedAgentPreflight; `Path.of("")` would otherwise resolve
            // to this process's own directory and make the verdict caller-cwd
            // dependent.
            //
            // 日本語
            // 空の `workspace-cwd` は ManagedAgentPreflight と
            // 同じく「Workspace の cwd は未設定」を意味する。
            // `Path.of("")` とするとこのプロセスのディレクトリに
            // 解決され、判定が呼び出し側の cwd に左右されてしまう。
            if (!StringUtils.isBlank(broker.getWorkspaceCwd())
                    && candidate.startsWith(Path.of(broker.getWorkspaceCwd()).toRealPath())) {
                throw new IllegalStateException(recoveryDirectoryOutsideRootsMessage());
            }
            if (!broker.getWorkspaceCreationRoot().isBlank()
                    && candidate.startsWith(Path.of(broker.getWorkspaceCreationRoot()).toRealPath())) {
                throw new IllegalStateException(recoveryDirectoryOutsideRootsMessage());
            }
            for (var mount : broker.getWorkspaceMounts()) {
                if (candidate.startsWith(Path.of(mount.root()).toRealPath())) {
                    throw new IllegalStateException(recoveryDirectoryOutsideRootsMessage());
                }
            }
        } catch (IOException error) {
            throw new IllegalStateException("Runtime recovery directory could not be verified", error);
        }
    }

    private static String recoveryDirectoryOutsideRootsMessage() {
        return "Runtime recovery directory must be outside Workspace roots; set"
                + " QWEN_MANAGED_AGENT_RUNTIME_STATE_DIRECTORY outside every configured Workspace"
                + " root, or opt out with QWEN_MANAGED_AGENT_RUNTIME_DURABLE_LOCAL_PROCESS=false"
                + " and QWEN_MANAGED_AGENT_RUNTIME_TRUSTED_LOCAL_REBOOT_RECOVERY=false";
    }

    // 【補足】状態ディレクトリの所有者として期待するユーザー。サービスユーザー未設定なら自プロセスの実行ユーザー。
    private static UserPrincipal expectedOwner(String serviceUser) throws IOException {
        if (StringUtils.isBlank(serviceUser)) {
            return RuntimeStateFiles.processOwner();
        }
        return FileSystems.getDefault().getUserPrincipalLookupService()
                .lookupPrincipalByName(serviceUser);
    }

    // 【補足】状態ディレクトリの preflight 検査。結果は PASS / WARN / FAIL の Check で返す。
    // - durable かつ既存: ワークスペース外・正規パス・所有者・権限（rwx------）を検証
    // - durable かつ未作成: シンボリックリンクを含まず、親が作成可能な状態かを検証（作成は起動時）
    // - 非 durable: 作成可能か、既存ならディレクトリで書き込み・検索可能か
    private static Check directoryCheck(String name, String path, boolean durable,
            ManagedAgentSettings.RuntimeBroker broker, String serviceUser) {
        if (StringUtils.isBlank(path)) {
            return new Check(name, Status.FAIL, "not configured",
                    "set the directory");
        }
        Path directory = Path.of(path);
        if (durable) {
            // Delegate to the same checks create() runs instead of re-deriving
            // them: the store validates an existing directory itself, and both
            // shapes must lie outside the Workspace roots.
            //
            // 日本語
            // 条件を別に実装せず、create() と同じ検証処理に委ねる。
            // 既存ディレクトリはストア自体が検証し、どちらの構成でも
            // Workspace のルートの外に置く必要がある。
            Path absolute = directory.toAbsolutePath().normalize();
            if (Files.exists(directory, LinkOption.NOFOLLOW_LINKS)) {
                try {
                    requireRecoveryDirectoryOutsideWorkspaces(broker, absolute);
                    if (!absolute.equals(absolute.toRealPath())) {
                        throw new IOException("Recovery path is not canonical");
                    }
                    // Judge ownership against the account the Broker runs as,
                    // not the checker: root --check is recommended, so the owner
                    // operand is the configured service account. The store
                    // enforces the same ownership as its own process at startup.
                    // With no service account configured the Broker runs as its
                    // launcher, which a checker that does not own the directory
                    // (root --check of a bare deployment) cannot be assumed to
                    // be: ownership is then unjudgeable, so it warns instead of
                    // failing, while type, mode and canonicality still fail.
                    //
                    // 日本語
                    // 所有権は検査を行うアカウントではなく Broker の実行アカウントに
                    // 対して評価する。root での --check が推奨されるので、
                    // 所有者の比較には設定済みのサービスアカウントを使う。
                    // ストアも起動時に自身のプロセスのアカウントで同じ所有権を要求する。
                    // サービスアカウントを設定しない場合、Broker は起動者の
                    // アカウントで動くが、ディレクトリを所有しない検査プロセス（素の
                    // デプロイに root で --check した場合など）がその
                    // 起動者とは限らない。その場合、所有権は判定不能として失敗させず警告する。
                    // 種類、モード、正規パスの違反は引き続き失敗とする。
                    if (StringUtils.isBlank(serviceUser)) {
                        UserPrincipal owner = Files.getOwner(absolute);
                        if (!owner.equals(RuntimeStateFiles.processOwner())) {
                            RuntimeStateFiles.validate(absolute, true, owner);
                            return new Check(name, Status.WARN,
                                    path + " is owned by " + owner.getName()
                                            + ", not the checking account",
                                    "set QWEN_MANAGED_AGENT_SERVICE_USER to the account that"
                                            + " launches the Broker, or run --check as that"
                                            + " account");
                        }
                    }
                    RuntimeStateFiles.validate(absolute, true, expectedOwner(serviceUser));
                } catch (UserPrincipalNotFoundException unknown) {
                    return new Check(name, Status.WARN,
                            path + " cannot be judged: service account " + serviceUser
                                    + " does not exist",
                            "create the account, or correct QWEN_MANAGED_AGENT_SERVICE_USER");
                } catch (IOException | RuntimeException error) {
                    return new Check(name, Status.FAIL,
                            path + " is not a valid durable state directory: " + error.getMessage(),
                            "use a canonical, owner-private rwx------ directory owned by the"
                                    + " service account, outside the Workspace roots");
                }
                return new Check(name, Status.PASS, path, null);
            }
            // The store refuses a symlinked recovery path and creates the leaf
            // single-level, then fsyncs the parent for READ: the parent must
            // already exist, be readable, writable and searchable, and the
            // path must be symlink-free.
            //
            // 日本語
            // ストアはシンボリックリンクを経由する復旧パスを拒否する。
            // 末尾の 1 階層だけを作成し、親を READ で開いて
            // fsync するため、親はすでに存在して読み取り・書き込み・検索が可能で、
            // パスにシンボリックリンクを含んではならない。
            for (Path current = absolute; current != null; current = current.getParent()) {
                if (Files.isSymbolicLink(current)) {
                    return new Check(name, Status.FAIL, path + " is under a symbolic link",
                            "point the state directory at a canonical path; the durable store"
                                    + " refuses a symlinked recovery path");
                }
            }
            Path parent = absolute.getParent();
            if (parent == null || !Files.isDirectory(parent)
                    || !Files.isReadable(parent) || !Files.isWritable(parent)
                    || !Files.isExecutable(parent)) {
                return new Check(name, Status.FAIL, path + " cannot be created",
                        "ensure the parent directory " + parent
                                + " exists and is readable, writable and searchable");
            }
            try {
                requireRecoveryDirectoryOutsideWorkspaces(broker, absolute);
            } catch (RuntimeException error) {
                return new Check(name, Status.FAIL, path + " " + error.getMessage(), null);
            }
            return new Check(name, Status.WARN,
                    path + " does not exist yet; created during Broker wiring", null);
        }
        if (!Files.exists(directory, LinkOption.NOFOLLOW_LINKS)) {
            // The ephemeral provisioner creates the state directory at first
            // spawn, so an absent but creatable path no longer refuses the
            // deployment.
            //
            // 日本語
            // 一時プロビジョナーは最初のワーカー生成時に
            // 状態ディレクトリを作るため、
            // 未作成でも作成可能なパスならデプロイを拒否しない。
            if (canCreateDirectory(directory)) {
                return new Check(name, Status.WARN,
                        path + " does not exist yet; created at first Runtime spawn", null);
            }
            return new Check(name, Status.FAIL,
                    path + " cannot be created", "create it or fix the parent directory permissions");
        }
        if (!Files.isDirectory(directory)) {
            return new Check(name, Status.FAIL,
                    path + " is not a directory", "create it");
        }
        if (!Files.isWritable(directory) || !Files.isExecutable(directory)) {
            return new Check(name, Status.FAIL, path + " is not writable and searchable",
                    "grant write and search access to the service account");
        }
        return new Check(name, Status.PASS, path, null);
    }

    private static Check executableCheck(String name, String path) {
        if (StringUtils.isBlank(path)) {
            return new Check(name, Status.FAIL, "not configured",
                    "set the executable path");
        }
        return Files.isExecutable(Path.of(path))
                ? new Check(name, Status.PASS, path, null)
                : new Check(name, Status.FAIL, path + " is not executable",
                        "install the executable or fix its path");
    }

    private static Check readableCheck(String name, String path) {
        if (StringUtils.isBlank(path)) {
            return new Check(name, Status.FAIL, "not configured",
                    "set the worker entry path");
        }
        return Files.isReadable(Path.of(path))
                ? new Check(name, Status.PASS, path, null)
                : new Check(name, Status.FAIL, path + " is not readable",
                        "install the Qwen Code CLI or fix its path");
    }
}
