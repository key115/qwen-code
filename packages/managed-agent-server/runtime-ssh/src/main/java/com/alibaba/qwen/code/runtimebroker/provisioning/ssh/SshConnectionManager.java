package com.alibaba.qwen.code.runtimebroker.provisioning.ssh;

import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.host.HostCommandRunner;
import com.alibaba.qwen.code.runtimebroker.host.HostCommandRunner.Result;
import com.alibaba.qwen.code.runtimebroker.host.WorkspaceFileProcess;
import com.alibaba.qwen.code.runtimebroker.spi.SshConnections;
import com.alibaba.qwen.code.runtimebroker.spi.SshRuntimeNode;

import java.io.IOException;
import java.net.ConnectException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.StandardProtocolFamily;
import java.net.URI;
import java.net.UnixDomainSocketAddress;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.channels.OverlappingFileLockException;
import java.nio.channels.SocketChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.ReentrantReadWriteLock;

// 【補足】このファイルの役割: SSH ランタイム方式で、Broker（このサーバー）とリモートノードの間の
// SSH 接続を管理する。OpenSSH の「ControlMaster（多重化接続）」機能を使い、ノードごとに 1 本の
// マスター接続（制御ソケット）を張り、その上で次の操作を行う。
//   1. bootstrap()/upload(): リモートで `node <qwen エントリー> managed-runtime-bootstrap` を実行し、
//      JSON を stdin で渡して JSON 応答を受け取る（ワーカーの起動・観測・ファイルアップロードなど）。
//   2. resolveEndpoint(): リモートワーカーの 127.0.0.1:<port> へ届くローカルポート転送（ssh -O forward -L）を張り、
//      Broker から接続できるローカル URL を返す。
//   3. マスター接続確立時に逆方向転送（-R）を張り、リモートのワーカーが Broker のツール公開（publication）
//      エンドポイントへ 127.0.0.1:<publicationPort> 経由で届くようにする。
// 生成元: SshRuntimeProviderFactory.java。主な利用者: SshRuntimeProvisioner.java（bootstrap 等を呼ぶ）。
// 状態（制御ソケット、ノード登録 JSON、転送一覧 JSON）は所有者専用（rwx------）ディレクトリに置き、
// controller.lock のファイルロックで同じディレクトリを複数の Broker が同時に使わないようにする。
/** Owns SSH control sockets and ephemeral forwarding addresses, never remote workers. （SSH の制御ソケットと一時的なポート転送先を所有する。リモートワーカーは所有しない。） */
public final class SshConnectionManager implements SshConnections {
    private static final System.Logger LOG = System.getLogger(SshConnectionManager.class.getName());
    private static final int RECORD_LIMIT = 64 * 1024;
    private static final Duration COMMAND_TIMEOUT = Duration.ofSeconds(60);
    private final URI publicationEndpoint;
    private final Path socketDirectory;
    private final CommandRunner runner;
    private final FileChannel ownershipChannel;
    private final FileLock ownershipLock;
    // 【補足】ノード ID → マスター接続。
    private final Map<String, Connection> connections = new ConcurrentHashMap<>();
    // 【補足】リース（leaseKey）→ 経路（どのノードのどのリモートエンドポイントか）。
    // direct は SSH を経由せず直接つなぐリースの集合。同じリースが両方に入らないよう検査する。
    private final Map<List<Object>, Route> routes = new ConcurrentHashMap<>();
    private final Set<List<Object>> direct = ConcurrentHashMap.newKeySet();
    private final Map<String, Object> nodeLocks = new ConcurrentHashMap<>();
    // 【補足】bootstrap 実行中は読み取りロック、close() 時に書き込みロックを取り、
    // 実行中の bootstrap がすべて終わるまで close() を待たせるために使う。
    private final ReentrantReadWriteLock bootstraps = new ReentrantReadWriteLock();
    // 【補足】JVM 終了時に close() を呼ぶシャットダウンフック（SSH マスター接続を残さないため）。
    private final Thread exitHook;
    private volatile boolean closed;

    public SshConnectionManager(URI publicationEndpoint) {
        this(publicationEndpoint, defaultDirectory(publicationEndpoint), HostCommandRunner::run);
    }

    public SshConnectionManager(URI publicationEndpoint, Path controlDirectory) {
        this(publicationEndpoint, controlDirectory, HostCommandRunner::run);
    }

    SshConnectionManager(URI publicationEndpoint, CommandRunner runner) {
        this(publicationEndpoint, defaultDirectory(publicationEndpoint), runner);
    }

    // 【補足】本体のコンストラクター。runner はテストで差し替えられるよう注入可能にしている。
    // 1. publicationEndpoint が認証情報等を含まない http URL か検証
    // 2. 制御ディレクトリを所有者専用で作成し、controller.lock を tryLock()（取れなければ別の Broker が使用中）
    // 3. シャットダウンフックを登録
    SshConnectionManager(URI publicationEndpoint, Path controlDirectory, CommandRunner runner) {
        if (publicationEndpoint == null || !"http".equals(publicationEndpoint.getScheme())
                || publicationEndpoint.getHost() == null || publicationEndpoint.getUserInfo() != null
                || publicationEndpoint.getRawQuery() != null || publicationEndpoint.getRawFragment() != null
                || runner == null) {
            throw new IllegalArgumentException("An HTTP publication endpoint and SSH runner are required");
        }
        this.publicationEndpoint = publicationEndpoint;
        this.runner = runner;
        try {
            socketDirectory = controlDirectory.toAbsolutePath().normalize();
            privateDirectory(socketDirectory);
            FileChannel channel = FileChannel.open(socketDirectory.resolve("controller.lock"),
                    Set.of(StandardOpenOption.CREATE, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS),
                    PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
            try {
                requirePrivateFile(socketDirectory.resolve("controller.lock"));
                FileLock lock = channel.tryLock();
                if (lock == null) {
                    throw controllerBusy();
                }
                ownershipChannel = channel;
                ownershipLock = lock;
            } catch (IOException | RuntimeException failure) {
                channel.close();
                throw failure;
            }
        } catch (OverlappingFileLockException failure) {
            throw controllerBusy();
        } catch (IOException failure) {
            throw unavailable(failure);
        }
        exitHook = new Thread(this::close, "runtime-ssh-exit");
        Runtime.getRuntime().addShutdownHook(exitHook);
    }

    /** Sends credentials only through SSH stdin; command arguments contain trusted paths alone. （認証情報は SSH の標準入力だけで渡す。コマンド引数に含めるのは信頼済みのパスだけである。） */
    public Map<String, Object> bootstrap(SshRuntimeNode node, Map<String, Object> fields) {
        return bootstrap(node, fields, false);
    }

    public Map<String, Object> upload(SshRuntimeNode node, Map<String, Object> fields) {
        return bootstrap(node, fields, true);
    }

    // 【補足】bootstrap/upload の共通実装。
    // 1. 要求を JSON 化し、サイズ上限を確認
    // 2. マスター接続を取得（無ければ確立）し、ControlMaster=no で既存接続を相乗りしてコマンドを実行
    //    ファイル操作（files）を含む場合は先に `--help` でリモート CLI が必要な機能に対応しているか確認する
    // 3. 応答 {protocolVersion:1, ok:true, result:{...}} なら result を返す。
    //    {ok:false, error:{code, retryable}} ならリモートのエラーを 503（再試行可）/409 に変換する。
    //    それ以外の形は 502（プロトコル違反）。
    // リモートのパスは quote() でシングルクォートし、シェルのインジェクションを防ぐ。
    private Map<String, Object> bootstrap(SshRuntimeNode node, Map<String, Object> fields, boolean upload) {
        byte[] input = JsonCodec.encode(fields);
        if (input.length > (upload ? WorkspaceFileProcess.MAX_UPLOAD_REQUEST_BYTES : RECORD_LIMIT)) {
            throw new IllegalArgumentException("SSH bootstrap request exceeds its size limit");
        }
        Result exchange;
        bootstraps.readLock().lock();
        try {
            requireOpen();
            Connection connection = connection(node);
            List<String> command = base(node, connection.socket());
            command.addAll(List.of("-o", "ControlMaster=no"));
            command.add(node.sshHost());
            command.add(quote(node.nodeExecutable()) + " " + quote(node.qwenEntry())
                    + " managed-runtime-bootstrap");
            if (fields.containsKey("files")) {
                List<String> help = new ArrayList<>(command);
                help.set(help.size() - 1, help.getLast() + " --help");
                WorkspaceFileProcess.requireCapability(runner.run(List.copyOf(help), new byte[]{'{', '}'}, COMMAND_TIMEOUT), upload);
            }
            if (upload) {
                command.set(command.size() - 1, command.getLast() + " --workspace-file-upload");
            }
            exchange = runner.run(List.copyOf(command), input, COMMAND_TIMEOUT);
        } finally {
            bootstraps.readLock().unlock();
        }
        if (exchange.exitCode() != 0 || exchange.stdout().length > RECORD_LIMIT) {
            throw unavailable(null);
        }
        Map<String, Object> envelope;
        try {
            envelope = JsonCodec.parseObject(exchange.stdout(), "SSH bootstrap response");
        } catch (RuntimeException failure) {
            throw protocol();
        }
        if (!Long.valueOf(1).equals(BrokerValues.exactLong(envelope.get("protocolVersion")))) {
            throw protocol();
        }
        if (Boolean.TRUE.equals(envelope.get("ok")) && envelope.size() == 3
                && envelope.get("result") instanceof Map<?, ?> result) {
            return stringMap(result);
        }
        if (Boolean.FALSE.equals(envelope.get("ok")) && envelope.size() == 3
                && envelope.get("error") instanceof Map<?, ?> error
                && error.get("code") instanceof String code && code.matches("ssh_runtime_[a-z_]{1,80}")
                && error.get("retryable") instanceof Boolean retryable) {
            throw new RuntimeBrokerException(retryable ? 503 : 409, code,
                    "Remote Runtime operation could not be completed.", retryable);
        }
        throw protocol();
    }

    // 【補足】リース（ワーカーへの接続権）を、SSH 経由で到達するノードに結び付けて登録する。
    // 同じリースが別ノードや direct に既に登録されていれば衝突（409）として拒否する。
    public void register(RuntimeLease lease, SshRuntimeNode node) {
        requireRemoteEndpoint(lease.getEndpoint());
        synchronized (nodeLock(node)) {
            synchronized (this) {
                requireOpen();
                List<Object> key = leaseKey(lease);
                Route previous = routes.get(key);
                if (direct.contains(key) || previous != null && !previous.node().equals(node)) {
                    throw conflict();
                }
                routes.putIfAbsent(key, new Route(node, lease.getEndpoint()));
            }
        }
    }

    /** Used only after the routing provisioner has selected an explicitly direct provider. （ルーティングを行うプロビジョナーが明示的に直接接続するプロバイダーを選択した後だけ使う。） */
    public synchronized void registerDirect(RuntimeLease lease) {
        requireOpen();
        if (routes.containsKey(leaseKey(lease))) {
            throw conflict();
        }
        direct.add(leaseKey(lease));
    }

    /** Returns only a transport address; the lease retains its original remote origin. （転送用のアドレスだけを返す。リースには元のリモートオリジンを維持する。） */
    // 【補足】手順:
    //   1. direct 登録ならリースのエンドポイントをそのまま返す
    //   2. 準備済み（ready）の転送があれば再利用
    //   3. 無ければ空きローカルポートを選び、「準備中」として転送一覧ファイルに記録してから
    //      ssh -O forward で転送を追加。成功したら ready に更新して返す（最大 3 回試行）
    // 先に記録するのは、ssh の応答が失われても後で転送を取り消せるようにするため。
    public URI resolveEndpoint(RuntimeLease lease) {
        requireOpen();
        Route route = routes.get(leaseKey(lease));
        if (route == null) {
            if (direct.contains(leaseKey(lease))) {
                return lease.getEndpoint();
            }
            throw conflict();
        }
        Connection connection = connection(route.node());
        synchronized (nodeLock(route.node())) {
            requireOpen();
            if (routes.get(leaseKey(lease)) != route || connections.get(route.node().nodeId()) != connection) {
                throw unavailable(null);
            }
            Forward forwarded = connection.forwards().get(route.endpoint());
            if (forwarded != null) {
                if (forwarded.ready()) {
                    return forwarded.endpoint();
                }
                cancelForward(connection, route.endpoint(), forwarded);
                recordForward(connection, route.endpoint(), null);
            }
            for (int attempt = 0; attempt < 3; attempt++) {
                int port = availablePort();
                Forward pending = new Forward(URI.create("http://127.0.0.1:" + port), false);
                // A lost control reply must still leave enough evidence to cancel the listener.
                //
                // 日本語
                // 制御応答を失ってもリスナーを取り消せるだけの情報を残す必要がある。
                recordForward(connection, route.endpoint(), pending);
                List<String> command = control(route.node(), connection.socket(), "forward");
                command.add("-L");
                command.add("127.0.0.1:" + port + ":127.0.0.1:" + route.endpoint().getPort());
                command.add(route.node().sshHost());
                Result result = runner.run(List.copyOf(command), new byte[0], COMMAND_TIMEOUT);
                if (result.exitCode() == 0) {
                    recordForward(connection, route.endpoint(), new Forward(pending.endpoint(), true));
                    return pending.endpoint();
                }
                cancelForward(connection, route.endpoint(), pending);
                recordForward(connection, route.endpoint(), null);
            }
            throw unavailable(null);
        }
    }

    // 【補足】リモートノード側から見たツール公開エンドポイントの URL（逆方向転送されたポート）。
    public URI publicationEndpoint(SshRuntimeNode node) {
        return URI.create("http://127.0.0.1:" + node.publicationPort()
                + (publicationEndpoint.getRawPath() == null ? "" : publicationEndpoint.getRawPath()));
    }

    // 【補足】リースの登録を解除する。同じ経路を使う最後のリースであれば、ポート転送も取り消す。
    public void forget(RuntimeLease lease) {
        List<Object> key = leaseKey(lease);
        Route route;
        synchronized (this) {
            direct.remove(key);
            route = routes.get(key);
        }
        if (route == null) {
            return;
        }
        synchronized (nodeLock(route.node())) {
            if (routes.get(key) != route) {
                return;
            }
            if (routes.values().stream().filter(route::equals).count() == 1) {
                Connection connection = connection(route.node());
                Forward forwarded = connection.forwards().get(route.endpoint());
                if (forwarded != null) {
                    cancelForward(connection, route.endpoint(), forwarded);
                    recordForward(connection, route.endpoint(), null);
                }
            }
            routes.remove(key, route);
        }
    }

    // 【補足】ノードのマスター接続を返す。既存の接続が生きていればそれを使い、
    // 死んでいればノード単位のロックを取って connect() で張り直す。
    private Connection connection(SshRuntimeNode node) {
        requireOpen();
        Connection previous = connections.get(node.nodeId());
        if (previous != null) {
            if (!previous.node().equals(node)) {
                throw conflict();
            }
            verifyConfiguration(node, previous.socket());
            if (checkConnection(node, previous.socket())) {
                requireOpen();
                return previous;
            }
        }
        synchronized (nodeLock(node)) {
            return connect(node, previous);
        }
    }

    // 【補足】マスター接続を確立する。前回の Broker が残した制御ソケットが生きていれば
    // 転送一覧ファイルを読み込んで再利用し、到達不能なら削除してから
    // `ssh -f -N -o ControlMaster=yes -R ...` でバックグラウンドのマスター接続を新たに張る。
    private Connection connect(SshRuntimeNode node, Connection failed) {
        requireOpen();
        Connection old = connections.get(node.nodeId());
        if (old != null && !old.node().equals(node)) {
            throw conflict();
        }
        Path socket = socketDirectory.resolve("n" + identity(node.nodeId()));
        verifyConfiguration(node, socket);
        if (old != null || Files.exists(socket, LinkOption.NOFOLLOW_LINKS)) {
            if ((old == null || old != failed) && checkConnection(node, socket)) {
                return old == null ? rememberConnection(new Connection(node, socket, readForwards(node, socket))) : old;
            }
            removeUnreachableSocket(socket);
        }
        Connection created = new Connection(node, socket, new ConcurrentHashMap<>());
        writeForwards(created, created.forwards());
        List<String> command = base(node, socket);
        command.addAll(List.of("-o", "ControlMaster=yes", "-o", "ControlPersist=no", "-o",
                "ExitOnForwardFailure=yes", "-f", "-N", "-R", "127.0.0.1:" + node.publicationPort()
                        + ":" + publicationEndpoint.getHost() + ":" + publicationPort(), node.sshHost()));
        if (runner.run(List.copyOf(command), new byte[0], COMMAND_TIMEOUT).exitCode() != 0) {
            throw unavailable(null);
        }
        return rememberConnection(created);
    }

    private void cancelForward(Connection connection, URI remote, Forward forward) {
        List<String> command = control(connection.node(), connection.socket(), "cancel");
        command.addAll(List.of("-L", "127.0.0.1:" + forward.endpoint().getPort()
                + ":127.0.0.1:" + remote.getPort(), connection.node().sshHost()));
        if (runner.run(List.copyOf(command), new byte[0], COMMAND_TIMEOUT).exitCode() != 0
                && !forwardClosed(forward.endpoint())) {
            throw unavailable(null);
        }
    }

    // 【補足】転送の状態を、まずファイルに永続化してからメモリ上のマップに反映する（forward が null なら削除）。
    // 順番を逆にすると、クラッシュ時にファイルに残らない転送が生まれ、後で取り消せなくなる。
    private void recordForward(Connection connection, URI remote, Forward forward) {
        Map<URI, Forward> updated = new LinkedHashMap<>(connection.forwards());
        if (forward == null) {
            updated.remove(remote);
        } else {
            updated.put(remote, forward);
        }
        writeForwards(connection, updated);
        if (forward == null) {
            connection.forwards().remove(remote);
        } else {
            connection.forwards().put(remote, forward);
        }
    }

    private static Path forwardingRecord(Path socket) {
        return socket.resolveSibling(socket.getFileName() + ".forwards.json");
    }

    // 【補足】転送一覧ファイル（<socket>.forwards.json）を読み込んで厳密に検証する。
    // 形式・ノード ID の不一致や重複があれば、別の Broker の状態と混ざったとみなして衝突（409）にする。
    private Map<URI, Forward> readForwards(SshRuntimeNode node, Path socket) {
        Path record = forwardingRecord(socket);
        try {
            requirePrivateFile(record);
            if (Files.size(record) > RECORD_LIMIT) {
                throw conflict();
            }
            Map<String, Object> saved = JsonCodec.parseObject(Files.readAllBytes(record), "SSH forwarding inventory");
            if (saved.size() != 3 || !Long.valueOf(1).equals(BrokerValues.exactLong(saved.get("version")))
                    || !node.nodeId().equals(saved.get("nodeId")) || !(saved.get("forwards") instanceof List<?> entries)) {
                throw conflict();
            }
            Map<URI, Forward> forwards = new ConcurrentHashMap<>();
            Set<URI> local = new HashSet<>();
            for (Object entry : entries) {
                if (!(entry instanceof Map<?, ?> fields) || fields.size() != 3
                        || !(fields.get("remote") instanceof String remote) || !(fields.get("local") instanceof String address)
                        || !(fields.get("ready") instanceof Boolean ready)) {
                    throw conflict();
                }
                URI endpoint = URI.create(remote);
                URI forwarded = URI.create(address);
                requireRemoteEndpoint(endpoint);
                requireRemoteEndpoint(forwarded);
                if (forwards.putIfAbsent(endpoint, new Forward(forwarded, ready)) != null || !local.add(forwarded)) {
                    throw conflict();
                }
            }
            return forwards;
        } catch (IOException failure) {
            throw unavailable(failure);
        } catch (IllegalArgumentException failure) {
            throw conflict();
        }
    }

    // 【補足】転送一覧をアトミックに書き込む定石:
    //   一時ファイルに書く → fsync（force）→ ATOMIC_MOVE で置き換え → ディレクトリも fsync。
    // こうすると途中でクラッシュしても「古い内容」か「新しい内容」のどちらかが必ず残る。
    private void writeForwards(Connection connection, Map<URI, Forward> forwards) {
        var entries = forwards.entrySet().stream().map(entry -> Map.of("remote", entry.getKey().toString(),
                "local", entry.getValue().endpoint().toString(), "ready", entry.getValue().ready())).toList();
        byte[] bytes = JsonCodec.encode(Map.of("version", 1, "nodeId", connection.node().nodeId(), "forwards", entries));
        if (bytes.length > RECORD_LIMIT) {
            throw unavailable(null);
        }
        Path temporary = null;
        try {
            Path record = forwardingRecord(connection.socket());
            if (Files.exists(record, LinkOption.NOFOLLOW_LINKS)) {
                requirePrivateFile(record);
            }
            temporary = Files.createTempFile(socketDirectory, "forward-", ".tmp",
                    PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
            try (FileChannel file = FileChannel.open(temporary, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS)) {
                ByteBuffer buffer = ByteBuffer.wrap(bytes);
                while (buffer.hasRemaining()) {
                    file.write(buffer);
                }
                file.force(true);
            }
            Files.move(temporary, record, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            try (FileChannel directory = FileChannel.open(socketDirectory, StandardOpenOption.READ, LinkOption.NOFOLLOW_LINKS)) {
                directory.force(true);
            }
        } catch (IOException failure) {
            throw unavailable(failure);
        } finally {
            if (temporary != null) {
                try {
                    Files.deleteIfExists(temporary);
                } catch (IOException failure) {
                    LOG.log(System.Logger.Level.WARNING,
                            "SSH forwarding record cleanup failed ({0})", failure.getClass().getSimpleName());
                }
            }
        }
    }

    private boolean checkConnection(SshRuntimeNode node, Path socket) {
        requirePrivateSocket(socket);
        List<String> check = control(node, socket, "check");
        check.add(node.sshHost());
        return runner.run(List.copyOf(check), new byte[0], COMMAND_TIMEOUT).exitCode() == 0;
    }

    private Connection rememberConnection(Connection created) {
        synchronized (this) {
            if (!closed) {
                connections.put(created.node().nodeId(), created);
                return created;
            }
        }
        closeConnection(created);
        throw unavailable(null);
    }

    // 【補足】制御ソケットごとにノード設定（ホスト、実行ファイル、許可ルートなど）を登録ファイルに保存し、
    // 以後は現在の設定と一致することを確認する。設定が変わったのに古いソケットを使い回すのを防ぐ。
    private void verifyConfiguration(SshRuntimeNode node, Path socket) {
        Path registration = socket.resolveSibling(socket.getFileName() + ".json");
        Map<String, Object> expected = Map.of("version", 1, "nodeId", node.nodeId(), "sshHost", node.sshHost(),
                "nodeExecutable", node.nodeExecutable(), "qwenEntry", node.qwenEntry(),
                "stateDirectory", node.stateDirectory(), "allowedRoots", node.allowedRoots(),
                "publicationEndpoint", publicationEndpoint.toString(), "publicationPort", node.publicationPort());
        try {
            if (Files.notExists(registration, LinkOption.NOFOLLOW_LINKS)) {
                if (Files.exists(socket, LinkOption.NOFOLLOW_LINKS)) {
                    throw conflict();
                }
                try (FileChannel file = FileChannel.open(registration,
                        Set.of(StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS),
                        PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))) {
                    ByteBuffer bytes = ByteBuffer.wrap(JsonCodec.encode(expected));
                    while (bytes.hasRemaining()) {
                        file.write(bytes);
                    }
                    file.force(true);
                }
            }
            requirePrivateFile(registration);
            if (Files.size(registration) > RECORD_LIMIT || !BrokerValues.sameJsonMap(expected,
                    JsonCodec.parseObject(Files.readAllBytes(registration), "SSH control registration"))) {
                throw conflict();
            }
        } catch (IOException failure) {
            throw unavailable(failure);
        }
    }

    // 【補足】既定の制御ディレクトリ: /tmp/qwen-ssh-<ユーザー名のハッシュ>/c<エンドポイントのハッシュ>。
    // UNIX ドメインソケットのパス長には上限（約 104〜108 バイト）があるため、短いハッシュ名を使っている【推測】。
    private static Path defaultDirectory(URI publicationEndpoint) {
        Path directory = Path.of("/tmp", "qwen-ssh-" + identity(System.getProperty("user.name")));
        try {
            privateDirectory(directory);
        } catch (IOException failure) {
            throw unavailable(failure);
        }
        return directory.resolve("c" + identity(String.valueOf(publicationEndpoint)));
    }

    private static String identity(String value) {
        return UUID.nameUUIDFromBytes(value.getBytes(StandardCharsets.UTF_8)).toString().replace("-", "").substring(0, 16);
    }

    private static void privateDirectory(Path directory) throws IOException {
        Files.createDirectories(directory,
                PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")));
        if (!Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)) {
            throw conflict();
        }
        requirePrivateFile(directory);
    }

    // 【補足】シンボリックリンクでなく、所有者が自分で、グループ・その他に権限が無いことを要求する。
    // 他ユーザーが制御ソケットを乗っ取ったり、状態ファイルを書き換えたりするのを防ぐ。
    private static void requirePrivateFile(Path path) throws IOException {
        if (Files.isSymbolicLink(path) || !Files.getOwner(path, LinkOption.NOFOLLOW_LINKS).equals(path.getFileSystem()
                .getUserPrincipalLookupService().lookupPrincipalByName(System.getProperty("user.name")))
                || Files.getPosixFilePermissions(path, LinkOption.NOFOLLOW_LINKS).stream()
                        .anyMatch(permission -> permission.name().startsWith("GROUP_") || permission.name().startsWith("OTHERS_"))) {
            throw conflict();
        }
    }

    private static void requirePrivateSocket(Path socket) {
        try {
            if (Files.exists(socket, LinkOption.NOFOLLOW_LINKS)) {
                requirePrivateFile(socket);
            }
        } catch (IOException failure) {
            throw unavailable(failure);
        }
    }

    // 【補足】残っている制御ソケットに接続を試み、接続を拒否された（誰も待ち受けていない）ときだけ削除する。
    // 接続できてしまった場合は、まだ生きているので削除せず unavailable にする。
    private static void removeUnreachableSocket(Path socket) {
        try {
            if (Files.notExists(socket, LinkOption.NOFOLLOW_LINKS)) {
                return;
            }
            try (SocketChannel probe = SocketChannel.open(StandardProtocolFamily.UNIX)) {
                probe.configureBlocking(false);
                probe.connect(UnixDomainSocketAddress.of(socket));
                throw unavailable(null);
            } catch (ConnectException | NoSuchFileException absent) {
                Files.deleteIfExists(socket);
            }
        } catch (IOException failure) {
            throw unavailable(failure);
        }
    }

    private Object nodeLock(SshRuntimeNode node) {
        return nodeLocks.computeIfAbsent(node.nodeId(), ignored -> new Object());
    }

    private int publicationPort() {
        return publicationEndpoint.getPort() < 0 ? 80 : publicationEndpoint.getPort();
    }

    // 【補足】全 ssh コマンド共通のオプション。BatchMode（対話プロンプト無効）、StrictHostKeyChecking=yes
    // （未知のホスト鍵を拒否）、エージェント転送・ローカルコマンド無効など、安全側の設定にしている。
    private static List<String> base(SshRuntimeNode node, Path socket) {
        return new ArrayList<>(List.of("ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
                "-o", "ForwardAgent=no", "-o", "PermitLocalCommand=no",
                "-S", socket.toString()));
    }

    private static List<String> control(SshRuntimeNode node, Path socket, String operation) {
        List<String> command = base(node, socket);
        command.addAll(List.of("-O", operation));
        return command;
    }

    // 【補足】リースを識別するキー。List.of(...) は要素ごとの equals/hashCode を持つので、複合キーとして使える。
    private static List<Object> leaseKey(RuntimeLease lease) {
        return List.of(lease.getRuntimeInstanceId(), lease.getEndpoint(), lease.getToken(),
                lease.getLeaseId(), lease.getEpoch());
    }

    private static void requireRemoteEndpoint(URI endpoint) {
        if (!"http".equals(endpoint.getScheme()) || !"127.0.0.1".equals(endpoint.getHost())
                || endpoint.getPort() < 1 || endpoint.getPort() > 65535
                || !("".equals(endpoint.getPath()) || "/".equals(endpoint.getPath()))) {
            throw conflict();
        }
    }

    // 【補足】ポート 0 で一時的にバインドして OS に空きポートを選ばせる。閉じた後に他に取られる可能性があるので、
    // 呼び出し側（resolveEndpoint）は失敗時に再試行する。
    private static int availablePort() {
        try (ServerSocket socket = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            return socket.getLocalPort();
        } catch (IOException failure) {
            throw unavailable(failure);
        }
    }

    private static boolean forwardClosed(URI endpoint) {
        try (ServerSocket ignored = new ServerSocket(endpoint.getPort(), 1, InetAddress.getByName("127.0.0.1"))) {
            return true;
        } catch (IOException stillBound) {
            return false;
        }
    }

    // 【補足】POSIX シェル用のシングルクォート。値の中の ' は '\'' に置き換える。
    private static String quote(String value) {
        return "'" + value.replace("'", "'\\''") + "'";
    }

    private static Map<String, Object> stringMap(Map<?, ?> raw) {
        Map<String, Object> result = new LinkedHashMap<>();
        for (var entry : raw.entrySet()) {
            if (!(entry.getKey() instanceof String key)) {
                throw protocol();
            }
            result.put(key, entry.getValue());
        }
        return BrokerValues.immutableMap(result);
    }

    private void requireOpen() {
        if (closed) {
            throw unavailable(null);
        }
    }

    // 【補足】終了処理。closed を立てた後、書き込みロックを一瞬取って実行中の bootstrap を待ち、
    // 各ノードのロックを一度ずつ取得して進行中の接続処理を待ってから、全マスター接続を閉じ、
    // 最後に controller.lock を解放する。2 回目以降の呼び出しは何もしない。
    @Override
    public void close() {
        List<Connection> snapshot;
        List<Object> pending;
        synchronized (this) {
            if (closed) {
                return;
            }
            closed = true;
            pending = List.copyOf(nodeLocks.values());
        }
        bootstraps.writeLock().lock();
        bootstraps.writeLock().unlock();
        for (Object lock : pending) {
            synchronized (lock) {
                // A late launch must finish cleanup before the controller lock changes owner.
                //
                // 日本語
                // 起動が遅れて完了する場合は、コントローラーのロックが別の所有者に移る前に後始末を終える。
            }
        }
        synchronized (this) {
            snapshot = List.copyOf(connections.values());
            routes.clear();
            direct.clear();
            connections.clear();
        }
        for (Connection connection : snapshot) {
            closeConnection(connection);
        }
        try (ownershipChannel) {
            ownershipLock.release();
        } catch (IOException failure) {
            LOG.log(System.Logger.Level.WARNING,
                    "SSH controller ownership cleanup failed ({0})", failure.getClass().getSimpleName());
        }
        if (Thread.currentThread() != exitHook) {
            try {
                Runtime.getRuntime().removeShutdownHook(exitHook);
            } catch (IllegalStateException ignored) {
            }
        }
    }

    private void closeConnection(Connection connection) {
        try {
            List<String> command = control(connection.node(), connection.socket(), "exit");
            command.add(connection.node().sshHost());
            runner.run(List.copyOf(command), new byte[0], Duration.ofSeconds(5));
        } catch (RuntimeException ignored) {
            // Closing a control socket cannot establish remote worker stop proof.
            //
            // 日本語
            // 制御ソケットを閉じたことは、リモートワーカーが停止した証拠にはならない。
            LOG.log(System.Logger.Level.WARNING,
                    "SSH control socket cleanup failed ({0})", ignored.getClass().getSimpleName());
        }
    }

    private static RuntimeBrokerException unavailable(Throwable failure) {
        return new RuntimeBrokerException(503, "ssh_runtime_unavailable", "SSH Runtime connection is unavailable.",
                true, failure);
    }

    private static RuntimeBrokerException protocol() {
        return new RuntimeBrokerException(502, "ssh_runtime_protocol_invalid", "SSH bootstrap response is invalid.", false);
    }

    private static RuntimeBrokerException conflict() {
        return new RuntimeBrokerException(409, "ssh_runtime_identity_conflict", "SSH Runtime identity conflicts.", false);
    }

    private static RuntimeBrokerException controllerBusy() {
        return new RuntimeBrokerException(503, "ssh_runtime_controller_busy", "SSH control state is owned by another Broker.", true);
    }

    // 【補足】コマンド実行の抽象。本番では HostCommandRunner::run、テストではモックを使う。
    @FunctionalInterface
    interface CommandRunner {
        Result run(List<String> command, byte[] input, Duration timeout);
    }

    private record Forward(URI endpoint, boolean ready) {
    }

    private record Connection(SshRuntimeNode node, Path socket, Map<URI, Forward> forwards) {
    }

    private record Route(SshRuntimeNode node, URI endpoint) {
    }
}
