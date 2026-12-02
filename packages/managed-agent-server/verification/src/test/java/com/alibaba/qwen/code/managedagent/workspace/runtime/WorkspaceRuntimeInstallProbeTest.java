package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.persistence.JdbcWorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceStorageGuard;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

import java.nio.file.Files;
import java.nio.file.Path;

import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * The W2 settlement probe {@link WorkspaceRuntimeResolver#verifyInstallable}
 * against real directories: it must accept exactly what a tool-turn
 * acquisition accepts and refuse every substitution early, while claiming
 * nothing and contacting no worker.
 *
 * W2 の確定時検査 WorkspaceRuntimeResolver.verifyInstallable を実ディレクトリで検証する。
 * ツールターンの取得が許すものだけを許し、すり替わった対象はすべて早期に拒否する。
 * 操作権を取得せず、ワーカーにも連絡しない。
 */
public class WorkspaceRuntimeInstallProbeTest {
    private static final String TENANT = "probe-tenant";
    private static final String STORAGE = "probe-storage";

    @TempDir
    private Path temporary;

    @Test
    public void acceptsNestedAndRefusesMissingFileAndAliasedDirectories() throws Exception {
        Path root = Files.createDirectory(temporary.resolve("mount"))
                .toRealPath();
        Files.createDirectories(root.resolve("services/api"));
        Files.createFile(root.resolve("plain-file"));
        Files.createSymbolicLink(root.resolve("alias"),
                root.resolve("services"));
        Files.createSymbolicLink(root.resolve("leaf-link"),
                root.resolve("services/api"));
        Files.createSymbolicLink(root.resolve("loop-a"),
                root.resolve("loop-a"));
        WorkspaceRuntimeResolver resolver = resolver(root);

        assertThatCode(() -> resolver.verifyInstallable(
                binding("services/api"), "services/api"))
                .doesNotThrowAnyException();
        // The Workspace root itself is a legal target.
        // Workspace のルート自体も有効な対象である。
        assertThatCode(() -> resolver.verifyInstallable(
                binding("services/api"), "."))
                .doesNotThrowAnyException();
        assertProbeRefused(resolver, "services/missing");
        assertProbeRefused(resolver, "plain-file");
        // ENOTDIR / ELOOP are the structural verdict too — on some JDKs
        // they surface as a bare FileSystemException, so the classifier
        // walks the ancestor chain rather than keying on the class.
        // ENOTDIR と ELOOP も構造上の問題と判定する。JDK によっては単なる FileSystemException
        // として現れるため、クラス名だけで判断せず上位ディレクトリをたどる。
        assertProbeRefused(resolver, "plain-file/lib");
        assertProbeRefused(resolver, "loop-a/lib");
        assertProbeRefused(resolver, "alias");
        assertProbeRefused(resolver, "alias/api");
        assertProbeRefused(resolver, "leaf-link");
        assertProbeRefused(resolver, "..");
    }

    @Test
    public void refusesUnknownStorageAndAMountWhoseIdentityMoved() throws Exception {
        Path root = Files.createDirectory(temporary.resolve("mount"))
                .toRealPath();
        Files.createDirectories(root.resolve("services/api"));
        WorkspaceRuntimeResolver resolver = resolver(root);

        assertThatThrownBy(() -> resolver.verifyInstallable(
                new ContextBinding(TENANT, "ws-a", 1, "other-storage",
                        "services/api", "cfg", 1), "services/api"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> org.assertj.core.api.Assertions.assertThat(
                                error.getCode())
                                .isEqualTo("workspace_unavailable"));

        // Swap the mount root for a sibling allocated while the original
        // still exists, so the new directory provably holds a fresh inode
        // on every filesystem, then delete the original.
        // 元のマウントルートがまだ存在する間に、同じ親の下に代替ディレクトリを作って置き換え、元のものを
        // 削除する。こうすればどのファイルシステムでも新しいディレクトリの inode が元と異なることを確認
        // できる。
        Path replacement = Files.createDirectory(
                temporary.resolve("replacement"));
        Files.createDirectories(replacement.resolve("services/api"));
        deleteRecursively(root);
        Files.move(replacement, root);
        assertProbeRefused(resolver, "services/api");
    }

    // When verified recovery is enabled, the probe re-runs the storage
    // guard's mount verification of the **candidate** binding only — the
    // target directory differs from the current one here, so no current-
    // binding call can hide behind it.
    // 検証付き復旧が有効なら、ストレージガードのマウント検証をやり直すのは候補バインディングだけで
    // ある。ここでは対象ディレクトリを現行と異ならせるため、現行バインディングの検査が紛れて通ることは
    // ない。
    @Test
    public void aGuardedMountVerifiesTheProbeTarget() throws Exception {
        Path root = Files.createDirectory(temporary.resolve("mount"))
                .toRealPath();
        Files.createDirectories(root.resolve("services/api"));
        Files.createDirectories(root.resolve("services/b"));
        WorkspaceStorageGuard guard = mock(WorkspaceStorageGuard.class);
        when(guard.enabled()).thenReturn(true);
        var dataSource = probeDataSource("probe-guarded");
        WorkspaceRuntimeResolver guarded = new WorkspaceRuntimeResolver(
                null, com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(new JdbcTemplate(
                        dataSource),
                        new DataSourceTransactionManager(dataSource), guard)),
                mountProperties(root));

        ContextBinding bound = binding("services/api");
        assertThatCode(() -> guarded.verifyInstallable(bound, "services/b"))
                .doesNotThrowAnyException();
        org.mockito.Mockito.verify(guard).verifyProbe(
                org.mockito.ArgumentMatchers.argThat(candidate ->
                        "services/b".equals(candidate.getCwdRelative())));
        // The negative half: no second guard call, in particular none
        // against the current binding (would permanently refuse the escape).
        // 逆のケース。ガードを2回呼ばず、とりわけ現行バインディングに対して呼んではならない。
        // 呼ぶとこの復旧経路を永久に拒否してしまう。
        org.mockito.Mockito.verifyNoMoreInteractions(guard);

        org.mockito.Mockito.doThrow(WorkspaceExecutionStore.unavailable())
                .when(guard).verifyProbe(
                        org.mockito.ArgumentMatchers.any(
                                ContextBinding.class));
        assertThatThrownBy(() -> guarded.verifyInstallable(bound,
                "services/b"))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> org.assertj.core.api.Assertions.assertThat(
                                error.getCode())
                                .isEqualTo("workspace_unavailable"));
    }

    private void assertProbeRefused(WorkspaceRuntimeResolver resolver,
            String target) {
        // Every reachable probe refusal here is the structural, terminal
        // verdict — the retryable arm is a momentary I/O failure only, and
        // no call site in this suite raises it.
        // このテストで実際に得られる拒否はすべて構造上の終端判定である。再試行可能なのは一時的な I/O
        // 失敗だけで、このテストの呼び出し箇所はそれを起こさない。
        assertThatThrownBy(() -> resolver.verifyInstallable(
                binding("services/api"), target))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> {
                            org.assertj.core.api.Assertions.assertThat(
                                    error.getCode())
                                    .isEqualTo("workspace_unavailable");
                            org.assertj.core.api.Assertions.assertThat(
                                    error.isRetryable()).isFalse();
                        });
    }

    // A mount root or target directory that is GONE is the structural
    // verdict the terminal refusal names (NoSuchFileException), not an
    // I/O blip to retry forever — the earlier classification drew the
    // line at the origin class and let a vanished mount wedge the
    // Session against session_context_busy with unbounded retries.
    // マウントルートまたは対象ディレクトリが消失した場合（NoSuchFileException）は、終端拒否に該当する
    // 構造上の問題であり、永久に再試行すべき一時的な I/O 障害ではない。以前は例外が発生した側のクラス
    // で線引きし、マウントの消失でセッションが session_context_busy を返しながら際限なく再試行してい
    // た。
    @Test
    public void aVanishedTargetOrMountRootRefusesTerminally() throws Exception {
        Path root = Files.createDirectory(temporary.resolve("mount"))
                .toRealPath();
        Files.createDirectories(root.resolve("gone"));
        Files.delete(root.resolve("gone"));
        WorkspaceRuntimeResolver resolver = resolver(root);
        assertProbeRefused(resolver, "gone");

        deleteRecursively(root);
        assertProbeRefused(resolver, "services/api");
    }

    // The mirror direction: a MOMENTARY I/O failure classifies retryable,
    // never the terminal verdict — the shared rule probes with throwing
    // calls, and only the catch arms classify. A single segment past the
    // filesystem's name limit throws FileSystemException (ENAMETOOLONG)
    // from the readAttributes probe: a generic IOException — neither
    // NoSuchFileException nor AccessDeniedException — deterministic on
    // POSIX. Collapsing the catch(IOException) arm into unavailable()
    // turns this red.
    // 逆の場合、一時的な I/O の失敗は終端とせず再試行可能に分類する。共通規則は例外を投げる呼び出しで
    // 検査し、catch の分岐だけで結果を分類する。POSIX ではファイル名の長さの上限を超えた単一のパス要素
    // を readAttributes で読むと、FileSystemException（ENAMETOOLONG）が確実に発生する。
    // これは NoSuchFileException でも AccessDeniedException でもない一般の IOException である。
    // catch(IOException) の分岐を unavailable() にまとめると検証が失敗する。
    @Test
    public void aMomentaryIoFailureClassifiesRetryable() throws Exception {
        org.junit.jupiter.api.Assumptions.assumeTrue(java.nio.file
                .FileSystems.getDefault().supportedFileAttributeViews()
                .contains("posix"));
        Path root = Files.createDirectory(temporary.resolve("mount"))
                .toRealPath();
        WorkspaceRuntimeResolver resolver = resolver(root);
        assertThatThrownBy(() -> resolver.verifyInstallable(
                binding("services/api"), "a".repeat(256)))
                .isInstanceOfSatisfying(RuntimeBrokerException.class,
                        error -> {
                            org.assertj.core.api.Assertions.assertThat(
                                    error.getCode())
                                    .isEqualTo("workspace_unavailable");
                            org.assertj.core.api.Assertions.assertThat(
                                    error.isRetryable()).isTrue();
                        });
    }

    // The guard verifies the candidate binding, not the current one: a
    // Session whose present directory is already gone must still be
    // movable — that is the escape this feature exists for.
    // ガードは現在のバインディングではなく候補のバインディングを検証する。現在のディレクトリが既に消え
    // たセッションも移動できる必要があり、それがこの機能が提供する復旧経路である。
    @Test
    public void theGuardVerifiesTheCandidateBindingNotTheDestroyedCurrentOne()
            throws Exception {
        Path root = Files.createDirectory(temporary.resolve("mount"))
                .toRealPath();
        Files.createDirectories(root.resolve("gone"));
        Files.createDirectories(root.resolve("next"));
        Files.delete(root.resolve("gone"));
        WorkspaceStorageGuard guard = mock(WorkspaceStorageGuard.class);
        when(guard.enabled()).thenReturn(true);
        var dataSource = probeDataSource("probe-candidate");
        WorkspaceRuntimeResolver guarded = new WorkspaceRuntimeResolver(
                null, com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(new JdbcTemplate(
                        dataSource),
                        new DataSourceTransactionManager(dataSource), guard)),
                mountProperties(root));

        assertThatCode(() -> guarded.verifyInstallable(binding("gone"),
                "next")).doesNotThrowAnyException();
        org.mockito.Mockito.verify(guard).verifyProbe(
                org.mockito.ArgumentMatchers.argThat(candidate ->
                        "next".equals(candidate.getCwdRelative())));
        // And never against the destroyed current binding.
        // 破棄済みの現行バインディングに対して検査することはない。
        org.mockito.Mockito.verifyNoMoreInteractions(guard);
    }

    // The worker's install runs fs.access(R_OK|X_OK); the shared rule must
    // refuse everything it would — before any claim can be stranded, each
    // conjunct refusing alone: search-only is refused (read check), read-
    // only is refused (search check), nothing is refused (both), r-x is
    // accepted. uid-0 hosts bypass POSIX checks, so the gate measures the
    // seal's own effect instead of trusting attribute-view support.
    // ワーカーの設置処理は fs.access(R_OK|X_OK) を使う。共通規則は、操作権が取り残される前に同じ条件で
    // 拒否しなければならない。探索のみは読み取り条件で、読み取りのみは探索条件で、どちらもない場合は両
    // 条件で拒否し、r-x は受理する。UID 0 の環境では POSIX の許可検査が制限にならないため、属性ビュー
    // 対応の有無だけを根拠とせず、テストが施したアクセス制限自体の効果を測る。
    @Test
    public void theProbeRefusesAnUnreadableOrUnsearchableTarget() throws Exception {
        org.junit.jupiter.api.Assumptions.assumeTrue(java.nio.file
                .FileSystems.getDefault().supportedFileAttributeViews()
                .contains("posix"));
        Path root = Files.createDirectory(temporary.resolve("mount"))
                .toRealPath();
        Path probe = Files.createDirectory(root.resolve("probe"));
        Files.setPosixFilePermissions(probe,
                java.nio.file.attribute.PosixFilePermissions
                        .fromString("---------"));
        org.junit.jupiter.api.Assumptions.assumeTrue(
                !Files.isReadable(probe) || !Files.isExecutable(probe),
                "POSIX permission checks are not enforced for this uid");

        Path nothing = Files.createDirectory(root.resolve("nothing"));
        Files.setPosixFilePermissions(nothing,
                java.nio.file.attribute.PosixFilePermissions
                        .fromString("---------"));
        Path searchOnly = Files.createDirectory(root.resolve("search-only"));
        Files.setPosixFilePermissions(searchOnly,
                java.nio.file.attribute.PosixFilePermissions
                        .fromString("--x------"));
        Path readOnly = Files.createDirectory(root.resolve("read-only"));
        Files.setPosixFilePermissions(readOnly,
                java.nio.file.attribute.PosixFilePermissions
                        .fromString("r--------"));
        Path allowed = Files.createDirectory(root.resolve("allowed"));
        Files.setPosixFilePermissions(allowed,
                java.nio.file.attribute.PosixFilePermissions
                        .fromString("r-x------"));
        try {
            WorkspaceRuntimeResolver resolver = resolver(root);
            assertProbeRefused(resolver, "nothing");
            assertProbeRefused(resolver, "search-only");
            assertProbeRefused(resolver, "read-only");
            assertThatCode(() -> resolver.verifyInstallable(
                    binding("allowed"), "allowed"))
                    .doesNotThrowAnyException();
        } finally {
            var restore = java.nio.file.attribute.PosixFilePermissions
                    .fromString("rwx------");
            Files.setPosixFilePermissions(probe, restore);
            Files.setPosixFilePermissions(nothing, restore);
            Files.setPosixFilePermissions(searchOnly, restore);
            Files.setPosixFilePermissions(readOnly, restore);
            Files.setPosixFilePermissions(allowed, restore);
        }
    }

    private WorkspaceRuntimeResolver resolver(Path root) {
        var dataSource = probeDataSource("probe");
        return new WorkspaceRuntimeResolver(null,
                com.alibaba.qwen.code.managedagent.VerificationFixtures.configure(new JdbcWorkspaceExecutionStore(new JdbcTemplate(dataSource),
                        new DataSourceTransactionManager(dataSource))),
                mountProperties(root));
    }

    // The probe reads the storage kind to refuse an EXTERNAL tree the bridge
    // has no mount for, so its fixture needs the managed catalog: an empty
    // database is not one the production path can face.
    // 検査はストレージ種別を読んで、ブリッジがマウントを持たない EXTERNAL ツリーを拒否する。
    // フィクスチャには管理対象のカタログが必要で、本番経路が空のデータベースに出会うことはない。
    private static DriverManagerDataSource probeDataSource(String name) {
        var dataSource = new DriverManagerDataSource(
                "jdbc:h2:mem:" + name
                        + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE",
                "sa", "");
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema
                .initialize(dataSource);
        return dataSource;
    }

    private ManagedAgentProperties mountProperties(Path root) {
        ManagedAgentProperties properties = new ManagedAgentProperties();
        properties.getRuntimeBroker().setProvisioner("local-process");
        properties.getRuntimeBroker().setIsolationClass("session");
        properties.getRuntimeBroker().setWorkspaceMounts(java.util.List.of(
                new ManagedAgentProperties.RuntimeBroker.WorkspaceMount(
                        TENANT, STORAGE, root.toString())));
        return properties;
    }

    private static ContextBinding binding(String cwdRelative) {
        return new ContextBinding(TENANT, "ws-a", 1, STORAGE, cwdRelative,
                "cfg", 1);
    }

    private static void deleteRecursively(Path root) throws Exception {
        try (var tree = Files.walk(root)) {
            for (Path path : tree.sorted(java.util.Comparator.reverseOrder())
                    .toList()) {
                Files.delete(path);
            }
        }
    }
}
