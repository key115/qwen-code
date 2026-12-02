package com.alibaba.qwen.code.managedagent.preflight;

import org.springframework.boot.DefaultBootstrapContext;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.context.config.ConfigDataLocation;
import org.springframework.boot.context.config.ConfigDataNotFoundException;
import org.springframework.boot.context.config.ConfigDataResourceNotFoundException;
import org.springframework.boot.context.config.StandardConfigDataResource;
import org.springframework.boot.context.event.ApplicationEnvironmentPreparedEvent;
import org.springframework.boot.context.properties.bind.Bindable;
import org.springframework.boot.context.properties.bind.Binder;
import org.springframework.boot.context.properties.bind.PropertySourcesPlaceholdersResolver;
import org.springframework.boot.context.properties.source.ConfigurationPropertySources;
import org.springframework.boot.convert.ApplicationConversionService;
import org.springframework.boot.env.ConfigTreePropertySource;
import org.springframework.boot.env.EnvironmentPostProcessorApplicationListener;
import org.springframework.boot.env.OriginTrackedMapPropertySource;
import org.springframework.boot.env.PropertiesPropertySourceLoader;
import org.springframework.boot.env.PropertySourceLoader;
import org.springframework.boot.env.YamlPropertySourceLoader;
import org.springframework.boot.origin.Origin;
import org.springframework.boot.origin.OriginLookup;
import org.springframework.boot.origin.OriginTrackedResource;
import org.springframework.boot.origin.TextResourceOrigin;
import org.springframework.core.env.ConfigurableEnvironment;
import org.springframework.core.env.EnumerablePropertySource;
import org.springframework.core.env.PropertySource;
import org.springframework.core.env.SimpleCommandLinePropertySource;
import org.springframework.core.io.ClassPathResource;
import org.springframework.core.io.DefaultResourceLoader;
import org.springframework.core.io.FileUrlResource;
import org.springframework.core.io.Resource;
import org.springframework.core.io.ResourceLoader;
import org.springframework.util.ResourceUtils;
import org.springframework.util.StringUtils;
import org.yaml.snakeyaml.DumperOptions;
import org.yaml.snakeyaml.LoaderOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;
import org.yaml.snakeyaml.error.Mark;
import org.yaml.snakeyaml.error.MarkedYAMLException;
import org.yaml.snakeyaml.nodes.Tag;
import org.yaml.snakeyaml.reader.UnicodeReader;
import org.yaml.snakeyaml.representer.Representer;
import org.yaml.snakeyaml.resolver.Resolver;

import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.Reader;
import java.nio.file.AccessDeniedException;
import java.nio.file.DirectoryStream;
import java.nio.file.FileSystemException;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.EnumSet;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.Predicate;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The environment the server runs with, prepared the way
 * {@link SpringApplication} prepares it before it creates a context: the
 * arguments, the process environment, every environment post-processor on the
 * class path (configuration files at Spring Boot's default locations and at
 * the ones named, imports, profiles, {@code SPRING_APPLICATION_JSON}) and
 * relaxed binding. It starts no context, logs nothing and opens no
 * connection. Relative locations, such as the default {@code ./config/}, are
 * read in the working directory, as the server reads them, so the result is
 * the server's only when it runs with the unit's working directory.
 *
 * 日本語
 * サーバーの実行環境。{@link SpringApplication} がコンテキストの生成前に行うのと
 * 同じ方法で、引数、プロセスの環境変数、クラスパス上のすべての環境ポストプロセッサー（Spring
 * Boot の既定および指定の設定ファイル、インポート、プロファイル、
 * {@code SPRING_APPLICATION_JSON}）と緩やかなバインドを適用する。コンテキストを起動せず、
 * ログも出さず、接続も開かない。既定の {@code ./config/} などの相対パスはサーバーと
 * 同じく作業ディレクトリを基準に読むため、ユニットと同じ作業ディレクトリで実行した場合にだけ結果がサーバーと一致する。
 */
final class ServerEnvironment {
    // The one of Spring Boot's default locations it lists rather than looks
    // a file up in, relative to the working directory.
    //
    // 日本語
    // Spring Boot の既定の場所のうち、特定のファイル名を
    // 探さずディレクトリの内容を列挙する場所。作業ディレクトリからの相対パス。
    private static final String DEFAULT_WILDCARD = "config/*";
    // Those of the property source loaders Spring Boot registers.
    //
    // 日本語
    // Spring Boot が登録するプロパティソースローダーが扱うもの。
    private static final List<String> EXTENSIONS = List.of("yml", "yaml", "properties", "xml");
    // A location Spring reads as written rather than beside the file that
    // imports it, as its StandardConfigDataLocationResolver tells one.
    //
    // 日本語
    // インポート元ファイルの隣にあるものとして解決せず、Spring が表記どおりに読む場所。
    // StandardConfigDataLocationResolver と同じ基準で判定する。
    private static final Pattern FIXED = Pattern.compile("^[a-zA-Z][a-zA-Z0-9*]*?:");
    // A file name with the extension it is read by, as Spring's
    // FileExtensionHint tells one: app.conf[.properties].
    //
    // 日本語
    // Spring の FileExtensionHint と同じく、
    // 読み取りに使う拡張子を指定したファイル名。例は app.conf[.properties]。
    private static final Pattern HINT = Pattern.compile("^(.*)\\[(\\.\\w+)](?!\\[)$");
    private static final String IMPORT = "spring.config.import";
    private static final String LOOKED_UP = "qwen-managed-agent-preflight-looked-up";

    private ServerEnvironment() {
    }

    /**
     * How Spring reads a configuration file: by the property source loader
     * its location names, by the file's extension or the one the location
     * hints, as YAML or as .properties, whose loader reads a file whose name
     * ends in .xml as XML.
     *
     * 日本語
     * Spring による設定ファイルの読み方。場所が示すプロパティソースローダーを使い、
     * ファイルの拡張子または場所の拡張子ヒントによって YAML か .properties として読む。
     * .properties のローダーは名前が .xml で終わるファイルを XML として読む。
     */
    enum Format {
        YAML, PROPERTIES, XML;

        static Format read(boolean yaml, String fileName) {
            return yaml ? YAML : fileName.endsWith(".xml") ? XML : PROPERTIES;
        }

        /** The format of a file by the loader that reads it, or null for another loader. （読み取りに使われたローダーによるファイル形式。それ以外のローダーなら null。） */
        static Format read(Class<?> loader, String fileName) {
            boolean yaml = YamlPropertySourceLoader.class.isAssignableFrom(loader);
            return yaml || PropertiesPropertySourceLoader.class.isAssignableFrom(loader)
                    ? read(yaml, fileName) : null;
        }

        /**
         * The formats Spring reads a file of this name in at a location that
         * hints no extension: the one its extension names, in any case, or
         * either for a name with none, which a hint must have named.
         *
         * 日本語
         * 拡張子ヒントのない場所で、この名前のファイルを Spring が読む形式。拡張子が示す形式は
         * 大文字・小文字を区別しない。拡張子がない場合はヒントによる指定が必要なため、どちらの形式の可能性もある。
         */
        static Set<Format> named(String fileName) {
            String lower = fileName.toLowerCase(Locale.ROOT);
            if (lower.endsWith(".yml") || lower.endsWith(".yaml")) {
                return EnumSet.of(YAML);
            }
            if (lower.endsWith(".properties") || lower.endsWith(".xml")) {
                return EnumSet.of(read(false, fileName));
            }
            return EnumSet.of(YAML, PROPERTIES);
        }
    }

    /**
     * Prepares {@code environment}, whose process variables and system
     * properties a test may replace. Throws what Spring would throw at start:
     * for a named location that does not exist, or a file it cannot read.
     *
     * 日本語
     * {@code environment} を準備する。テストはプロセスの環境変数とシステムプロパティを置き換えられる。
     * 指定した場所が存在しない、ファイルを読めないなどの場合、実際の Spring の起動時と同じ例外を送出する。
     */
    static ConfigurableEnvironment prepare(String[] args,
            ConfigurableEnvironment environment) {
        SpringApplication application = new SpringApplication();
        application.setWebApplicationType(WebApplicationType.SERVLET);
        // Kept before Spring reads a file, so a failure leaves what it looked for.
        //
        // 日本語
        // Spring がファイルを読む前に記録し、失敗したときも探していた場所が残るようにする。
        LookedUp lookedUp = new LookedUp();
        environment.getPropertySources().addLast(lookedUp);
        application.setResourceLoader(lookedUp.loader());
        environment.setConversionService(new ApplicationConversionService());
        if (args.length > 0) {
            environment.getPropertySources().addFirst(
                    new SimpleCommandLinePropertySource(args));
        }
        ConfigurationPropertySources.attach(environment);
        new EnvironmentPostProcessorApplicationListener().onApplicationEvent(
                new ApplicationEnvironmentPreparedEvent(
                        new DefaultBootstrapContext(), application, args,
                        environment));
        ConfigurationPropertySources.attach(environment);
        return environment;
    }

    /**
     * The files Spring looked a configuration file up at while it prepared
     * an environment, whether one was there or not, as its own resolver
     * named them from a location's spelling: with the extension a location
     * hints, the variant of each profile it activated, and relative to the
     * working directory where the location is; each with the format of the
     * loader that read it, which the location names, none where Spring read
     * nothing there. It holds no property; it keeps them with the
     * environment for {@link #files} and the rest.
     *
     * 日本語
     * Spring が環境を準備するときに設定を探したファイルを、存在の有無を問わず記録する。名前は Spring 自身の
     * リゾルバーが場所の表記から決め、拡張子ヒント、有効化した各プロファイルの派生名、相対指定の場合の作業ディレクトリを反映する。
     * 各ファイルには、その場所で指定されたローダーが読んだ形式を残す。Spring が何も読まなかった場合は形式なし。
     * ここにはプロパティを置かず、{@link #files} などが使えるよう環境と一緒にこれらの情報を保持する。
     */
    private static final class LookedUp extends EnumerablePropertySource<Map<Path, Set<Format>>> {
        LookedUp() {
            super(LOOKED_UP, new LinkedHashMap<>());
        }

        // Enumerable and empty, so a binder skips it for every name.
        //
        // 日本語
        // 列挙可能だが中身は空なので、バインダーはどの名前を調べるときも読み飛ばす。
        @Override
        public String[] getPropertyNames() {
            return new String[0];
        }

        @Override
        public Object getProperty(String name) {
            return null;
        }

        ResourceLoader loader() {
            return new DefaultResourceLoader() {
                @Override
                public Resource getResource(String location) {
                    Resource resource = super.getResource(location);
                    // A directory is one Spring lists for a wildcard, or
                    // checks is there when it found no file in it.
                    //
                    // 日本語
                    // ディレクトリは、ワイルドカードを展開するため Spring が
                    // 列挙するか、中にファイルが見つからず存在を確認する対象である。
                    Path file = location.endsWith("/") ? null : path(resource);
                    if (file == null) {
                        return resource;
                    }
                    Set<Format> formats = getSource().computeIfAbsent(file,
                            looked -> EnumSet.noneOf(Format.class));
                    if (!(resource instanceof FileUrlResource url)) {
                        return resource;
                    }
                    // The loader that reads it is the one opening it.
                    //
                    // 日本語
                    // リソースを開くのは、実際にそれを読むローダーである。
                    return new FileUrlResource(url.getURL()) {
                        @Override
                        public InputStream getInputStream() throws IOException {
                            Format format = reader(file);
                            if (format != null) {
                                formats.add(format);
                            }
                            return super.getInputStream();
                        }
                    };
                }
            };
        }
    }

    /** The format of the property source loader on the stack, or null for none. （スタック上にあるプロパティソースローダーの形式。該当するローダーがなければ null。） */
    private static Format reader(Path file) {
        String name = String.valueOf(file.getFileName());
        return StackWalker.getInstance(StackWalker.Option.RETAIN_CLASS_REFERENCE).walk(
                frames -> frames.map(StackWalker.StackFrame::getDeclaringClass)
                        .filter(PropertySourceLoader.class::isAssignableFrom)
                        .findFirst()
                        .map(loader -> Format.read(loader, name))
                        .orElse(null));
    }

    /**
     * The files Spring looked up for this environment, in the working
     * directory, each with the formats it read it in.
     *
     * 日本語
     * この環境について Spring が作業ディレクトリで探したファイルと、それぞれの読み取り形式。
     */
    private static Map<Path, Set<Format>> lookedUp(ConfigurableEnvironment environment,
            Path workingDirectory) {
        Map<Path, Set<Format>> files = new LinkedHashMap<>();
        if (environment.getPropertySources().get(LOOKED_UP) instanceof LookedUp lookedUp) {
            lookedUp.getSource().forEach((file, formats) -> files.computeIfAbsent(
                    workingDirectory.resolve(file).normalize(),
                    looked -> EnumSet.noneOf(Format.class)).addAll(formats));
        }
        return files;
    }

    /** The file a resource names, as relative as its location, or null for none. （リソースが示すファイル。場所が相対指定ならその相対パスを使い、該当するファイルがなければ null。） */
    private static Path path(Resource resource) {
        if (resource instanceof ClassPathResource || !resource.isFile()) {
            return null;
        }
        try {
            return resource.getFile().toPath();
        } catch (IOException | RuntimeException error) {
            // Nor can Spring read a file there.
            //
            // 日本語
            // Spring もその場所のファイルを読めない。
            return null;
        }
    }

    /**
     * The configuration files the server reads from the file system, highest
     * precedence first, each once, absolute and normalized: those that hold
     * a setting, each value file of a config tree among them, then those
     * Spring reads at a location without finding a setting, such as a copy
     * of the example with every line commented out. The packaged defaults
     * and other class path resources are left out.
     *
     * 日本語
     * サーバーがファイルシステムから読む設定ファイル。優先順位の高い順に、正規化した絶対パスで重複なく返す。
     * 先に設定を持つファイル（設定ツリーの各値ファイルを含む）、次にすべての行がコメントのサンプルなど、
     * Spring が読み込んだが設定が見つからなかったファイルを並べる。同梱の既定値やほかのクラスパスリソースは含めない。
     */
    static List<Path> files(ConfigurableEnvironment environment) {
        return files(environment, Path.of(""));
    }

    /** As above, with the working directory the default locations are in. （上と同じ処理に、既定の場所の基準となる作業ディレクトリを渡す。） */
    static List<Path> files(ConfigurableEnvironment environment, Path workingDirectory) {
        return files(environment, workingDirectory, true);
    }

    /**
     * The files among {@link #files} that Spring reads as configuration
     * files: all but a config tree's value files, though a path can be both,
     * as application.yml is under a config tree imported over config/. Each
     * has the formats Spring reads it in, by the loader that read it, which
     * its location names; by its extension where no loader was seen to.
     *
     * 日本語
     * {@link #files} のうち、Spring が設定ファイルとして読むもの。設定ツリーの値ファイルは通常対象外だが、
     * config/ をツリーとしてインポートしたときの application.yml のように 1 つのパスが両方を
     * 兼ねる場合もある。形式は場所が指定する実際のローダーから得る。読み取ったローダーを確認できなければ拡張子を使う。
     */
    static Map<Path, Set<Format>> configurationFiles(ConfigurableEnvironment environment) {
        return configurationFiles(environment, Path.of(""));
    }

    /** As above, with the working directory the default locations are in. （上と同じ処理に、既定の場所の基準となる作業ディレクトリを渡す。） */
    static Map<Path, Set<Format>> configurationFiles(ConfigurableEnvironment environment,
            Path workingDirectory) {
        Map<Path, Set<Format>> read = new LinkedHashMap<>();
        locationFiles(environment, workingDirectory, profiles(environment), new LinkedHashSet<>())
                .forEach((file, found) -> read.computeIfAbsent(file.toAbsolutePath().normalize(),
                        each -> EnumSet.noneOf(Format.class)).addAll(found.formats()));
        Map<Path, Set<Format>> files = new LinkedHashMap<>();
        for (Path file : files(environment, workingDirectory, false)) {
            Set<Format> formats = read.getOrDefault(file, Set.of());
            files.put(file, formats.isEmpty()
                    ? Format.named(String.valueOf(file.getFileName())) : formats);
        }
        return files;
    }

    private static List<Path> files(ConfigurableEnvironment environment, Path workingDirectory,
            boolean values) {
        Set<Path> files = sources(environment, values);
        for (Path file : locationFiles(environment, workingDirectory, profiles(environment),
                new LinkedHashSet<>()).keySet()) {
            if (Files.isRegularFile(file)) {
                files.add(file.toAbsolutePath().normalize());
            }
        }
        return new ArrayList<>(files);
    }

    /** The files the property sources came from, each value file among them or not. （プロパティソースの元ファイル。その中にある値ファイルと、それ以外のファイルを含む。） */
    private static Set<Path> sources(ConfigurableEnvironment environment, boolean values) {
        Set<Path> files = new LinkedHashSet<>();
        for (PropertySource<?> source : environment.getPropertySources()) {
            if (!(source instanceof EnumerablePropertySource<?> enumerable)
                    || !values && source instanceof ConfigTreePropertySource) {
                continue;
            }
            for (String name : enumerable.getPropertyNames()) {
                Path file = file(resource(OriginLookup.getOrigin(source, name)));
                if (file != null) {
                    files.add(file);
                }
            }
        }
        return files;
    }

    /**
     * Those of {@link #files} this can tell without reading a location, as
     * where one cannot be read: the files the property sources came from,
     * each value file of a config tree among them, and those a loader was
     * seen to read.
     *
     * 日本語
     * {@link #files} のうち、場所を調べなくても（照会できない場合などに）特定できるもの。
     * プロパティソースの元ファイル、その中の設定ツリーの各値ファイル、およびローダーが実際に読んだことを確認できたファイルが対象。
     */
    static List<Path> sourceFiles(ConfigurableEnvironment environment) {
        Set<Path> files = sources(environment, true);
        files.addAll(read(environment).keySet());
        return new ArrayList<>(files);
    }

    /**
     * As {@link #configurationFiles}, of {@link #sourceFiles}; where no loader
     * was seen to read a file, in each format it may be read in, as a
     * wildcard's hint may name either.
     *
     * 日本語
     * {@link #sourceFiles} を対象に {@link #configurationFiles} と同様の処理を行う。
     * 読み取ったローダーを確認できないファイルでは、ワイルドカードのヒントがどちらの形式も指定し得るため、読み取りの可能性がある各形式を使う。
     */
    static Map<Path, Set<Format>> sourceConfigurations(ConfigurableEnvironment environment) {
        Map<Path, Set<Format>> read = read(environment);
        Set<Path> configurations = sources(environment, false);
        configurations.addAll(read.keySet());
        Map<Path, Set<Format>> files = new LinkedHashMap<>();
        for (Path file : configurations) {
            Set<Format> formats = EnumSet.of(Format.YAML, Format.PROPERTIES);
            formats.addAll(Format.named(String.valueOf(file.getFileName())));
            files.put(file, read.getOrDefault(file, formats));
        }
        return files;
    }

    /** The files a loader was seen to read, absolute, with its formats. （ローダーが実際に読んだファイルの絶対パスと形式。） */
    private static Map<Path, Set<Format>> read(ConfigurableEnvironment environment) {
        Map<Path, Set<Format>> read = new LinkedHashMap<>();
        lookedUp(environment, Path.of("")).forEach((file, formats) -> {
            if (!formats.isEmpty()) {
                read.put(file.toAbsolutePath().normalize(), formats);
            }
        });
        return read;
    }

    /**
     * SnakeYAML as Spring's YAML loader sets it up: its safe constructor, no
     * timestamps, no duplicate keys and no limit on code points. Where
     * bounded, as for building what Spring did not, it keeps the limits on
     * aliases and recursive keys that Spring lifts; otherwise it lifts the
     * one on aliases too, for composing nodes, which share an alias rather
     * than expand it.
     *
     * 日本語
     * Spring の YAML ローダーと同じ設定の SnakeYAML。安全なコンストラクターを使い、
     * タイムスタンプ変換と重複キーを無効にし、コードポイント数は制限しない。Spring が
     * 構築しなかった内容を構築するなど上限が必要な場合は、Spring が解除するエイリアスと再帰キーの制限も残す。
     * それ以外のノードを組み立てる段階では、エイリアスを展開せず共有するため、その上限も解除する。
     */
    static Yaml yaml(boolean bounded) {
        LoaderOptions options = new LoaderOptions();
        options.setAllowDuplicateKeys(false);
        options.setCodePointLimit(Integer.MAX_VALUE);
        if (!bounded) {
            options.setMaxAliasesForCollections(Integer.MAX_VALUE);
        }
        DumperOptions dumper = new DumperOptions();
        return new Yaml(new SafeConstructor(options), new Representer(dumper), dumper, options,
                new Resolver() {
                    @Override
                    public void addImplicitResolver(Tag tag, Pattern regexp, String first,
                            int limit) {
                        if (tag != Tag.TIMESTAMP) {
                            super.addImplicitResolver(tag, regexp, first, limit);
                        }
                    }
                });
    }

    private static List<String> profiles(ConfigurableEnvironment environment) {
        String[] active = environment.getActiveProfiles();
        return List.of(active.length > 0 ? active : environment.getDefaultProfiles());
    }

    /**
     * A directory the server looks in for its configuration files that this
     * process cannot: Spring skips an optional file it cannot see, so it
     * would read none there, though the service account may. Listed when
     * Spring lists it rather than looks a name up in it, as it lists config/
     * for the wildcard location under it.
     *
     * 日本語
     * サーバーが設定を探す可能性があるが、このプロセスでは調べられないディレクトリ。Spring は見えない任意ファイルを
     * 読み飛ばすので、このプロセスからは何も読まないように見えてもサービスアカウントは読める場合がある。config/
     * 配下のワイルドカードのように Spring が名前の照会でなくディレクトリの列挙を行う場合は、その旨も記録する。
     */
    record Hidden(Path directory, boolean listed) {
    }

    /** The directories of {@link #files} this process cannot look in. （{@link #files} に関係するディレクトリのうち、このプロセスの権限で調べられないもの。） */
    static List<Hidden> hidden(ConfigurableEnvironment environment) {
        return hidden(environment, Path.of(""));
    }

    /** As above, with the working directory the default locations are in. （上と同じ処理に、既定の場所の基準となる作業ディレクトリを渡す。） */
    static List<Hidden> hidden(ConfigurableEnvironment environment, Path workingDirectory) {
        Set<Path> unlisted = new LinkedHashSet<>();
        List<Path> paths = new ArrayList<>(locationFiles(environment, workingDirectory,
                profiles(environment), unlisted).keySet());
        // A config tree Spring cannot see is skipped as an optional file is.
        //
        // 日本語
        // Spring から見えない設定ツリーは、任意のファイルと同様、読み飛ばす。
        for (Location named : named(environment, workingDirectory)) {
            if (named.tree()) {
                paths.addAll(expand(named.path(), unlisted));
            }
        }
        // Each directory, with whether only listing it is denied.
        //
        // 日本語
        // 各ディレクトリと、拒否された操作が内容の列挙だけかを示す情報。
        Map<Path, Boolean> hidden = new LinkedHashMap<>();
        for (Path path : paths) {
            Path barrier = barrier(path);
            if (barrier != null) {
                hidden.put(barrier, false);
            }
        }
        for (Path directory : unlisted) {
            Path barrier = barrier(directory);
            if (barrier != null) {
                hidden.put(barrier, false);
            } else {
                hidden.putIfAbsent(realPath(directory), true);
            }
        }
        List<Hidden> directories = new ArrayList<>();
        hidden.forEach((directory, listed) -> directories.add(new Hidden(directory, listed)));
        return directories;
    }

    // A directory it can reach, named as barrier names one, after its links.
    //
    // 日本語
    // リンクをたどった後に到達可能なディレクトリを、barrier と同じ表記で示す。
    private static Path realPath(Path directory) {
        try {
            return directory.toRealPath();
        } catch (IOException error) {
            return directory.toAbsolutePath().normalize();
        }
    }

    /**
     * The directory this process cannot enter on the way to a path, or null
     * where it can look the path up, whether or not anything is there. It
     * looks each name up as the kernel does, in the directory a symbolic link
     * on the way leads to, as ServiceAccount does for the service account.
     *
     * 日本語
     * パスをたどる途中でこのプロセスが進入できないディレクトリ。存在の有無を問わず対象を照会できる場合は null。途中にシンボリックリンクがあれば、
     * カーネルやサービスアカウント用の ServiceAccount と同じく、リンク先のディレクトリで次の名前を照会する。
     */
    private static Path barrier(Path path) {
        Path absolute = path.toAbsolutePath();
        Path current = Objects.requireNonNull(absolute.getRoot(), "an absolute path has a root");
        Deque<Path> names = new ArrayDeque<>();
        absolute.forEach(names::addLast);
        int links = 0;
        while (!names.isEmpty()) {
            Path name = names.removeFirst();
            if (name.toString().equals(".")) {
                continue;
            }
            if (name.toString().equals("..")) {
                // The current directory is already resolved, so this is its real parent.
                //
                // 日本語
                // 現在のディレクトリはすでに解決済みなので、これは実際の親ディレクトリである。
                current = current.getParent() == null ? current : current.getParent();
                continue;
            }
            Path next = current.resolve(name);
            BasicFileAttributes attributes;
            try {
                attributes = Files.readAttributes(next, BasicFileAttributes.class,
                        LinkOption.NOFOLLOW_LINKS);
            } catch (AccessDeniedException denied) {
                return current;
            } catch (IOException absent) {
                // Not there, or no directory on the way: Spring sees none either.
                //
                // 日本語
                // 対象が存在しないか、途中の要素がディレクトリではない。Spring からも見えない。
                return null;
            }
            if (!attributes.isSymbolicLink()) {
                current = next;
                continue;
            }
            Path target;
            try {
                target = ++links > ServiceAccount.MAX_SYMBOLIC_LINKS ? null
                        : Files.readSymbolicLink(next);
            } catch (IOException unreadable) {
                target = null;
            }
            if (target == null) {
                // A loop, which Spring cannot follow either.
                //
                // 日本語
                // シンボリックリンクが循環しており、Spring もたどれない。
                return null;
            }
            if (target.isAbsolute()) {
                current = Objects.requireNonNull(target.getRoot(), "an absolute path has a root");
            }
            List<Path> targetNames = new ArrayList<>();
            target.forEach(targetNames::add);
            for (int index = targetNames.size() - 1; index >= 0; index--) {
                names.addFirst(targetNames.get(index));
            }
        }
        return null;
    }

    /**
     * The config tree value files among {@link #files}, each with the
     * property it holds the value of, as its name is all that says whether
     * the value is a secret.
     *
     * 日本語
     * {@link #files} に含まれる設定ツリーの値ファイルと、それぞれが値を提供するプロパティ。値が機密情報かどうかを示すのはファイル名だけである。
     */
    static Map<Path, String> valueFiles(ConfigurableEnvironment environment) {
        Map<Path, String> values = new LinkedHashMap<>();
        for (PropertySource<?> source : environment.getPropertySources()) {
            if (source instanceof ConfigTreePropertySource tree) {
                for (String name : tree.getPropertyNames()) {
                    Path file = file(resource(tree.getOrigin(name)));
                    if (file != null) {
                        values.put(file, name);
                    }
                }
            }
        }
        return values;
    }

    /**
     * A location Spring reads without looking a file up: a config tree's
     * directory, or a wildcard, whose last name is *, which Spring lists,
     * with the name of the file it looks for in each directory of it, or
     * null where it looks for each configuration file's.
     *
     * 日本語
     * Spring がファイルの照会をせずに読む場所。設定ツリーのディレクトリ、または末尾の名前が * で Spring が内容を
     * 列挙するワイルドカードを指す。後者には各ディレクトリで探すファイル名を付け、設定ファイル名をそれぞれ探す場合は null とする。
     */
    private record Location(Path path, boolean tree, String file) {
    }

    /**
     * The config trees and wildcards named at the top level, by the
     * arguments or the process environment, and those imported, at the top
     * level or by a file Spring read. Spring looks up the files of every
     * other location, which prepare records.
     *
     * 日本語
     * 引数またはプロセス環境が最上位で指定する設定ツリーとワイルドカード、および最上位や読み込み済みのファイルからインポートされるもの。
     * それ以外の場所では Spring が個別にファイルを照会し、prepare が記録する。
     */
    private static List<Location> named(ConfigurableEnvironment environment,
            Path workingDirectory) {
        List<Location> named = new ArrayList<>();
        Binder binder = topLevel(environment);
        for (String property : List.of("spring.config.import",
                "spring.config.additional-location", "spring.config.location")) {
            for (String value : binder.bind(property, Bindable.listOf(String.class))
                    .orElse(List.of())) {
                locations(value, workingDirectory, null, named);
            }
        }
        // Spring honours an import a file declares, and no other location a
        // file sets; it reads a bare relative one beside that file's
        // location: the file's directory where Spring read the file through a
        // lookup, and the wildcard where it read it through one, as config/*/
        // for config/*/application.yml, which makes the import a wildcard too.
        // Another location may look a file up that a wildcard read first.
        //
        // 日本語
        // Spring がファイル内で指定された場所のうち利用するのはインポートだけである。
        // 単なる相対指定はインポート元の場所を基準に読む。個別の照会で見つけたファイルならその
        // ディレクトリ、ワイルドカードで見つけたものならそのワイルドカードが基準になる。
        // たとえば config/*/application.yml の基準は
        // config/*/ で、インポート自体もワイルドカードになる。
        // ワイルドカードが先に読んだファイルを、別の場所が個別に照会する場合もある。
        Set<Path> looked = new HashSet<>();
        lookedUp(environment, Path.of("")).forEach((file, formats) -> {
            if (!formats.isEmpty()) {
                looked.add(file.toAbsolutePath().normalize());
            }
        });
        for (PropertySource<?> source : environment.getPropertySources()) {
            if (!(source instanceof OriginTrackedMapPropertySource tracked)) {
                continue;
            }
            for (Map.Entry<String, Object> entry : tracked.getSource().entrySet()) {
                String key = entry.getKey();
                if (!key.equals(IMPORT) && !key.startsWith(IMPORT + "[")) {
                    continue;
                }
                Path declaring = file(resource(tracked.getOrigin(key)));
                if (declaring != null) {
                    // Spring reads a directory a location names as a file,
                    // such as one called application.properties, with its
                    // listing as keys. Only the root has no parent, and only
                    // an extension hint, as in file:/[.properties], names it,
                    // so an entry of / called spring.config.import reaches
                    // here as an import key. The config row then says the
                    // check cannot tell which other files the server reads,
                    // and why.
                    //
                    // 日本語
                    // 場所がディレクトリをファイルとして指す場合（たとえば
                    // application.properties というディレクトリ）、
                    // Spring はその内容の名前をキーとして読む。親を持たないのは
                    // ルートだけで、これをファイルとして指せるのは
                    // file:/[.properties] のような拡張子ヒントだけである。
                    // そのため / の中に spring.config.import と
                    // いう名前があると、ここにはインポートキーとして届く。この場合、
                    // 設定の検査項目はほかにサーバーが読むファイルを判定できないことと、その理由を示す。
                    Path directory = Objects.requireNonNull(declaring.getParent(),
                            () -> "Spring reads the directory " + declaring + " as a file ("
                                    + tracked.getName() + ")");
                    Path above = directory.getParent();
                    String base = looked.contains(declaring) || above == null
                            ? directory.toUri().toString()
                            : above.toUri() + "*/";
                    // Spring resolves a placeholder in it as in any value.
                    //
                    // 日本語
                    // 値に含まれるプレースホルダーは、ほかの値と同じように Spring が解決する。
                    for (String value : environment.resolvePlaceholders(
                            String.valueOf(entry.getValue())).split(",")) {
                        locations(value, workingDirectory, base, named);
                    }
                }
            }
        }
        return named;
    }

    /**
     * Adds the config trees and wildcards of one location value, which
     * Spring splits at semicolons, read with Spring's own rules: a
     * configtree: location, in the working directory when relative; and one
     * whose last directory is named *, opened as Spring opens a location,
     * after base, the importing file's location, when Spring reads it there.
     *
     * 日本語
     * 1 つの場所指定を Spring と同様にセミコロンで分け、含まれる設定ツリーとワイルドカードを追加する。
     * configtree: の相対指定は作業ディレクトリを基準とする。最後のディレクトリ名が * の場所も
     * Spring と同様に開き、インポート元が基準となる場合はその場所である base を基準にする。
     */
    private static void locations(String value, Path workingDirectory, String base,
            List<Location> named) {
        for (String each : value.split(";")) {
            ConfigDataLocation location = ConfigDataLocation.of(each.strip());
            if (location == null) {
                continue;
            }
            if (location.hasPrefix("configtree:")) {
                named.add(new Location(workingDirectory.resolve(
                        location.getNonPrefixedValue("configtree:")), true, null));
                continue;
            }
            // Spring takes a wildcard as the last directory, of a directory
            // location or of a file's.
            //
            // 日本語
            // Spring がワイルドカードとして扱うのは、ディレクトリを
            // 指定した場合もファイルを指定した場合も最後のディレクトリ部分である。
            String resource = location.getNonPrefixedValue("resource:");
            if (base != null && !resource.startsWith("/") && !FIXED.matcher(resource).lookingAt()) {
                resource = (base.endsWith("/") ? base : base + "/") + resource;
            }
            int slash = resource.lastIndexOf('/');
            if (!resource.substring(0, slash + 1).endsWith("*/")) {
                continue;
            }
            String file = resource.substring(slash + 1);
            String parent = resource.substring(0, slash + 1 - "*/".length());
            Path directory = path(open(parent));
            if (directory != null) {
                named.add(new Location(workingDirectory.resolve(directory).resolve("*"), false,
                        file.isEmpty() ? null : file));
            }
        }
    }

    // As Spring's LocationResourceLoader opens a location.
    //
    // 日本語
    // Spring の LocationResourceLoader と同じ方法で場所を開く。
    private static Resource open(String location) {
        String cleaned = StringUtils.cleanPath(location);
        return new DefaultResourceLoader().getResource(ResourceUtils.isUrl(cleaned) ? cleaned
                : ResourceUtils.FILE_URL_PREFIX + cleaned);
    }

    /**
     * A binder over the sources Spring reads before any file, as it reads
     * the locations and spring.config.name: the arguments, the process
     * environment and the other sources no configuration file adds.
     *
     * 日本語
     * Spring がファイルを読む前に使うソースに対するバインダー。場所と spring.config.name を
     * 読むときと同様に、引数、プロセスの環境変数、設定ファイル以外から追加されたソースを対象とする。
     */
    private static Binder topLevel(ConfigurableEnvironment environment) {
        List<PropertySource<?>> sources = new ArrayList<>();
        for (PropertySource<?> source : environment.getPropertySources()) {
            if (!(source instanceof OriginTrackedMapPropertySource)
                    && !(source instanceof ConfigTreePropertySource)) {
                sources.add(source);
            }
        }
        // from() skips the attached view of every source, files' included;
        // a placeholder resolves against the same sources, as Spring's.
        //
        // 日本語
        // from() は、ファイル由来を含む全ソースの結合済みビューを読み飛ばす。
        // プレースホルダーは Spring と同じソースに対して解決する。
        return new Binder(ConfigurationPropertySources.from(sources),
                new PropertySourcesPlaceholdersResolver(sources));
    }

    private static List<String> topLevel(ConfigurableEnvironment environment, String property) {
        return topLevel(environment).bind(property, Bindable.listOf(String.class))
                .orElse(List.of());
    }

    /**
     * The files Spring looks for: those prepare saw it look up, at a
     * location of any spelling and for each profile it activated; then, as
     * Spring lists a wildcard's directory itself, those in each directory a
     * wildcard names, the default config/* among them unless
     * spring.config.location is set: each name and extension, then its
     * variants for these profiles, or for any profile when profiles is null,
     * each with its profile. Adds to unlisted each directory a wildcard
     * names whose directories this process may not list.
     *
     * 日本語
     * Spring が探すファイルを列挙する。まず、表記の種類を問わず各場所と有効化した各プロファイルについて、
     * prepare が照会を確認したファイルを含める。ワイルドカードのディレクトリは Spring 自身が列挙するため、
     * それが示す各ディレクトリ内のファイルも含める。spring.config.location を指定しない限り既定の
     * config/* も対象となる。名前と拡張子の各組み合わせに加え、各プロファイルの派生名（profiles が
     * null ならすべてのプロファイル）をプロファイル名とともに記録する。ワイルドカードが示すディレクトリのうち、
     * このプロセスが下位ディレクトリを列挙できないものは unlisted に追加する。
     */
    private static Map<Path, Found> locationFiles(ConfigurableEnvironment environment,
            Path workingDirectory, List<String> profiles, Set<Path> unlisted) {
        Map<Path, Found> located = new LinkedHashMap<>();
        lookedUp(environment, workingDirectory).forEach((file, formats) ->
                located.put(file, new Found(null, formats)));
        Set<Path> read = new HashSet<>();
        located.forEach((file, found) -> {
            if (!found.formats().isEmpty()) {
                read.add(file.toAbsolutePath().normalize());
            }
        });
        List<Location> wildcards = new ArrayList<>();
        for (Location named : named(environment, workingDirectory)) {
            if (!named.tree()) {
                wildcards.add(named);
            }
        }
        Binder binder = topLevel(environment);
        // An empty spring.config.location replaces the defaults too.
        //
        // 日本語
        // spring.config.location の値が空であっても既定の場所を置き換える。
        if (!binder.bind("spring.config.location", Bindable.listOf(String.class)).isBound()) {
            wildcards.add(new Location(workingDirectory.resolve(DEFAULT_WILDCARD), false, null));
        }
        String[] names = binder.bind("spring.config.name", String[].class)
                .orElse(new String[] {"application"});
        List<Named> files = new ArrayList<>();
        for (Location wildcard : wildcards) {
            for (Path directory : expand(wildcard.path(), unlisted)) {
                if (wildcard.file() == null) {
                    for (String name : names) {
                        for (String extension : EXTENSIONS) {
                            files.add(new Named(directory, name, "." + extension,
                                    extension.startsWith("y")));
                        }
                    }
                    continue;
                }
                // As Spring names it: by the first loader whose extension it
                // ends in, in any case, with that loader's extension, or with
                // none where a location hints it; with none, Spring reads
                // nothing. A name that is only an extension leaves Spring a
                // location that is no wildcard, which it refuses.
                //
                // 日本語
                // Spring と同じ方法で名前を決める。末尾の拡張子に最初に
                // 一致するローダーを大文字・小文字を区別せず選び、そのローダーの拡張子を使う。
                // 場所が拡張子をヒントで指定する場合、ファイル名自体の拡張子は空となる。
                // ローダーがなければ Spring は何も読まない。名前全体が拡張子だけの場合、
                // 残る場所がワイルドカードにならず Spring は拒否する。
                Matcher hint = HINT.matcher(wildcard.file());
                String name = hint.matches() ? hint.group(1) + hint.group(2) : wildcard.file();
                for (String extension : EXTENSIONS) {
                    if (name.length() > extension.length()
                            && name.toLowerCase(Locale.ROOT).endsWith(extension)) {
                        files.add(new Named(directory,
                                name.substring(0, name.length() - extension.length() - 1),
                                hint.matches() ? "" : "." + extension, extension.startsWith("y")));
                        break;
                    }
                }
            }
        }
        for (Named file : files) {
            Path path = file.directory().resolve(file.root() + file.extension());
            if (!read.contains(path.toAbsolutePath().normalize())) {
                located.merge(path, new Found(null, file.formats(path)), Found::and);
            }
        }
        for (Named file : files) {
            variants(file, profiles).forEach((path, profile) -> {
                if (!read.contains(path.toAbsolutePath().normalize())) {
                    located.merge(path, new Found(profile, file.formats(path)), Found::and);
                }
            });
        }
        return located;
    }

    /**
     * A file Spring looks for: the profile it is the variant of, or null for
     * none, and the formats it reads it in, none where Spring read nothing.
     * What a loader was seen to read it in stands; otherwise each wildcard
     * that names the file adds the format Spring would read it in.
     *
     * 日本語
     * Spring が探すファイルと、対応するプロファイル（派生形でなければ null）、
     * 読み取り形式（Spring がその場所を読まなければ形式なし）。ローダーが実際に読んだ形式を確認できれば、
     * それを使う。それ以外では、そのファイルを指す各ワイルドカードについて Spring が読むはずの形式を追加する。
     */
    private record Found(String profile, Set<Format> formats) {
        Found and(Found other) {
            Set<Format> both = EnumSet.noneOf(Format.class);
            both.addAll(formats);
            both.addAll(other.formats());
            return new Found(profile, both);
        }
    }

    /**
     * The directory, or for a last name of *, each directory in its parent,
     * which goes to unlisted when this process may not list it.
     *
     * 日本語
     * 対象ディレクトリ。末尾の名前が * の場合は親の直下の各ディレクトリ。親の内容をこのプロセスが列挙できなければ unlisted に追加する。
     */
    private static List<Path> expand(Path location, Set<Path> unlisted) {
        Path name = location.getFileName();
        if (name == null || !name.toString().equals("*")) {
            return List.of(location);
        }
        List<Path> directories = new ArrayList<>();
        Path parent = location.getParent() == null ? Path.of("") : location.getParent();
        try (DirectoryStream<Path> nested =
                Files.newDirectoryStream(parent, ServerEnvironment::listedDirectory)) {
            nested.forEach(directories::add);
        } catch (AccessDeniedException denied) {
            unlisted.add(parent);
        } catch (IOException error) {
            // No such directory: Spring finds none either.
            //
            // 日本語
            // そのディレクトリは存在せず、Spring も何も見つけない。
        }
        directories.sort(null);
        return directories;
    }

    /**
     * Whether Spring reads an entry of a wildcard's directory as a directory
     * to look in: one not named from "..", as Spring skips those. One this
     * process cannot look at, as in a directory it may list but not enter,
     * counts, since the service account may; hidden() then names the
     * directory.
     *
     * 日本語
     * ワイルドカードのディレクトリ内のエントリを、Spring が検索先ディレクトリとみなすかを判定する。「..」で始まる名前は
     * Spring がスキップするため除く。列挙はできてもディレクトリに入れないなど、このプロセスが確認できないエントリも、
     * サービスアカウントなら確認できる可能性があるため対象に含める。この場合 hidden() がディレクトリを示す。
     */
    private static boolean listedDirectory(Path entry) {
        if (entry.getFileName().toString().startsWith("..")) {
            return false;
        }
        try {
            return Files.readAttributes(entry, BasicFileAttributes.class).isDirectory();
        } catch (AccessDeniedException denied) {
            return true;
        } catch (IOException gone) {
            return false;
        }
    }

    /**
     * A file as Spring names it: its directory, its name without the
     * extension, which a variant's profile follows, the extension, empty
     * where a location hints it, and whether the YAML loader reads it.
     *
     * 日本語
     * Spring の命名規則に従うファイル。ディレクトリ、拡張子なしの名前（派生形では後ろにプロファイル名が続く）、
     * 拡張子（場所のヒントで指定する場合は空）、YAML ローダーが読むかどうかを保持する。
     */
    private record Named(Path directory, String root, String extension, boolean yaml) {
        Set<Format> formats(Path file) {
            return EnumSet.of(Format.read(yaml, String.valueOf(file.getFileName())));
        }
    }

    /**
     * The profile variants of a file, as application-edge.yml is of
     * application.yml and app.conf-edge of app.conf[.properties], each with
     * its profile.
     *
     * 日本語
     * ファイルのプロファイル別の派生形とそのプロファイル。例として application.yml に対する
     * application-edge.yml、app.conf[.properties] に対する app.conf-edge がある。
     */
    private static Map<Path, String> variants(Named file, List<String> profiles) {
        Path directory = file.directory();
        String stem = file.root() + "-";
        String extension = file.extension();
        Map<Path, String> variants = new LinkedHashMap<>();
        if (profiles != null) {
            for (String profile : profiles) {
                variants.put(directory.resolve(stem + profile + extension), profile);
            }
            return variants;
        }
        List<Path> found = new ArrayList<>();
        try (DirectoryStream<Path> each = Files.newDirectoryStream(directory, path -> {
            String other = path.getFileName().toString();
            return other.startsWith(stem) && other.endsWith(extension)
                    && other.length() > stem.length() + extension.length();
        })) {
            each.forEach(found::add);
        } catch (IOException error) {
            // No such directory, or none to read.
            //
            // 日本語
            // 該当するディレクトリが存在しないか、読み取れるものがない。
        }
        found.sort(null);
        for (Path variant : found) {
            String other = variant.getFileName().toString();
            variants.put(variant, other.substring(stem.length(), other.length() - extension.length()));
        }
        return variants;
    }

    private static Resource resource(Origin origin) {
        for (Origin each = origin; each != null; each = each.getParent()) {
            if (each instanceof TextResourceOrigin text) {
                return text.getResource();
            }
        }
        return null;
    }

    /** The file a resource reads, or null for one on the class path. （リソースが読むファイル。クラスパス上のリソースなら null。） */
    private static Path file(Resource resource) {
        Resource each = resource;
        // Spring wraps each loaded resource with the origin of its location.
        //
        // 日本語
        // Spring は読み込んだ各リソースを、その場所の由来の情報とともにラップする。
        while (each instanceof OriginTrackedResource tracked) {
            each = tracked.getResource();
        }
        if (each == null || each instanceof ClassPathResource || !each.isFile()) {
            return null;
        }
        try {
            return each.getFile().toPath().toAbsolutePath().normalize();
        } catch (IOException error) {
            return null;
        }
    }

    /**
     * What a config row says of a failure of {@link #prepare}, and its fix;
     * the file this process cannot read when that is the failure, which the
     * server may read as another account.
     *
     * 日本語
     * {@link #prepare} の失敗について設定の検査項目で示す説明と対処方法。
     * ファイルを読めなかった場合はそのファイルを示す。サーバーが別アカウントであれば読める可能性がある。
     */
    record Failure(String detail, String fix, Path unreadable) {
        Failure(String detail, String fix) {
            this(detail, fix, null);
        }
    }

    /**
     * A failure of {@link #prepare} in an operator's words: the file or
     * location that does not exist; the file this process cannot read, or
     * the file and line of a YAML error, neither of which Spring's message
     * names; or Spring's own message with the cause that explains it.
     * {@code environment} is the one prepare was given, which still holds
     * the arguments and the process environment.
     *
     * 日本語
     * {@link #prepare} の失敗理由を運用者向けに示す。存在しないファイルや場所、
     * このプロセスが読めないファイル、YAML エラーのファイルと行（後二者は Spring のメッセージに
     * 出ない）、または Spring 自身のメッセージとそれを説明する原因を使う。
     * {@code environment} は prepare に渡したもので、引数とプロセスの環境変数を引き続き保持する。
     */
    static Failure failure(RuntimeException error, ConfigurableEnvironment environment) {
        return failure(error, environment, Files::isReadable, Files::notExists, Path.of(""));
    }

    /**
     * As above, with whether this process reads a file, whether it can tell
     * that a file does not exist, and the working directory the default
     * locations are in, which a test may decide.
     *
     * 日本語
     * 上記に加えて、このプロセスがファイルを読めるか、存在しないことを確認できるか、
     * 既定の場所の基準となる作業ディレクトリを指定する。テストでこれらの条件を決められる。
     */
    static Failure failure(RuntimeException error, ConfigurableEnvironment environment,
            Predicate<Path> readable, Predicate<Path> missing, Path workingDirectory) {
        String user = System.getProperty("user.name", "");
        if (error instanceof ConfigDataNotFoundException notFound) {
            Path file = notFound instanceof ConfigDataResourceNotFoundException resource
                    && resource.getResource() instanceof StandardConfigDataResource standard
                    ? file(standard.getResource()) : null;
            // Spring cannot tell a file from none behind a directory it may not enter.
            //
            // 日本語
            // Spring 自身も、入れないディレクトリの先にファイルがあるかどうかは判別できない。
            if (file != null && !missing.test(file)) {
                return unreadable(file, user);
            }
            return new Failure((file == null ? notFound.getReferenceDescription() : file)
                    + " does not exist", "create it, or correct the location that names it");
        }
        Map<Path, Found> located;
        try {
            located = locationFiles(environment, workingDirectory, null, new LinkedHashSet<>());
        } catch (RuntimeException unlisted) {
            // Spring's own error stands, and the files it looked up; a
            // second throw would end the check.
            //
            // 日本語
            // Spring 自身のエラーと、実際に探したファイルの情報を残す。
            // ここで再び例外を送出すると検査が終わってしまう。
            located = new LinkedHashMap<>();
            for (Map.Entry<Path, Set<Format>> looked
                    : lookedUp(environment, workingDirectory).entrySet()) {
                located.put(looked.getKey(), new Found(null, looked.getValue()));
            }
        }
        Set<Path> candidates = located.keySet();
        IOException io = cause(error, IOException.class);
        if (io != null) {
            // The file the error names, which an import inside another file
            // may have led to; else the first of those Spring reads that
            // this process cannot.
            //
            // 日本語
            // エラーが指すファイル。他ファイル内のインポートがそこを
            // 参照した場合もある。特定できなければ、Spring が
            // 読む候補のうちこのプロセスが読めない最初のファイルを使う。
            Path named = ioFile(io, workingDirectory);
            if (named != null && Files.isRegularFile(named) && !readable.test(named)) {
                return unreadable(named.toAbsolutePath().normalize(), user);
            }
            for (Path candidate : candidates) {
                if (Files.isRegularFile(candidate) && !readable.test(candidate)) {
                    return unreadable(candidate.toAbsolutePath().normalize(), user);
                }
            }
        }
        MarkedYAMLException marked = cause(error, MarkedYAMLException.class);
        if (marked != null) {
            // The files with the same problem at the same place, each once:
            // those Spring reads for certain, one it looked up or a variant of
            // a profile the arguments or the environment activate, else every
            // one, since a file may activate a profile too.
            //
            // 日本語
            // 同じ場所で同じ問題があるファイルをそれぞれ 1 回だけ返す。
            // Spring が確実に読むもの、実際に照会したもの、または引数・プロセス環境で
            // 有効になったプロファイルの派生形を選ぶ。これらで決められない場合は
            // ファイル自体がプロファイルを有効にすることもあるため、すべてを対象とする。
            Set<String> active = new LinkedHashSet<>(topLevel(environment, "spring.profiles.active"));
            active.addAll(topLevel(environment, "spring.profiles.include"));
            Set<String> matches = new LinkedHashSet<>();
            Set<String> read = new LinkedHashSet<>();
            for (Map.Entry<Path, Found> candidate : located.entrySet()) {
                Path file = candidate.getKey();
                if (Files.isRegularFile(file)
                        && sameProblem(yamlError(file, candidate.getValue().formats()), marked)) {
                    String name = file.toAbsolutePath().normalize().toString();
                    matches.add(name);
                    String profile = candidate.getValue().profile();
                    if (profile == null || active.contains(profile)) {
                        read.add(name);
                    }
                }
            }
            if (matches.isEmpty()) {
                // In a file Spring found without a lookup, as an import beside
                // a file a wildcard found.
                //
                // 日本語
                // ワイルドカードで見つけたファイルの隣からインポートした場合など、
                // Spring が個別に照会せず見つけたファイルの中にある。
                return yamlFailure("a configuration file", marked);
            }
            return yamlFailure(String.join(" or ", read.isEmpty() ? matches : read), marked);
        }
        String message = oneLine(error.getMessage());
        String cause = oneLine(ManagedAgentPreflight.rootMessage(error));
        // A wrapper's message often repeats its cause.
        //
        // 日本語
        // ラッパー例外のメッセージには原因例外と同じ内容が繰り返されることが多い。
        return new Failure(message.isEmpty() || message.contains(cause) ? cause
                : message + ": " + cause, "correct the configuration Spring names");
    }

    private static Failure unreadable(Path file, String user) {
        return new Failure(file + " is not readable by " + user,
                ManagedAgentPreflight.unreadableFix(user, file.toString()), file);
    }

    /** The file an I/O error is about, as the process opened it, or null. （I/O エラーの対象となったファイルを、プロセスが開いたときの表記で返す。不明なら null。） */
    private static Path ioFile(IOException error, Path workingDirectory) {
        String name = null;
        if (error instanceof FileSystemException system) {
            name = system.getFile();
        } else if (error instanceof FileNotFoundException && error.getMessage() != null) {
            // "<path> (<reason>)", as FileInputStream words it.
            //
            // 日本語
            // FileInputStream が使う「<path> (<reason>)」という表記。
            String message = error.getMessage();
            int reason = message.lastIndexOf(" (");
            name = reason > 0 && message.endsWith(")") ? message.substring(0, reason) : message;
        }
        if (name == null || name.isEmpty()) {
            return null;
        }
        try {
            return workingDirectory.resolve(name);
        } catch (InvalidPathException invalid) {
            return null;
        }
    }

    private static <T extends Throwable> T cause(Throwable error, Class<T> type) {
        Throwable each = error;
        // A cause chain may loop.
        //
        // 日本語
        // 原因例外の連鎖には循環があり得る。
        for (int depth = 0; each != null && depth < 32; depth++, each = each.getCause()) {
            if (type.isInstance(each)) {
                return type.cast(each);
            }
        }
        return null;
    }

    private static boolean sameProblem(MarkedYAMLException candidate, MarkedYAMLException thrown) {
        if (candidate == null || !Objects.equals(candidate.getProblem(), thrown.getProblem())) {
            return false;
        }
        Mark one = candidate.getProblemMark();
        Mark other = thrown.getProblemMark();
        return one == null ? other == null : other != null
                && one.getLine() == other.getLine() && one.getColumn() == other.getColumn();
    }

    private static Failure yamlFailure(String where, MarkedYAMLException error) {
        Mark mark = error.getProblemMark();
        return new Failure(where + (mark == null ? "" : ", line " + (mark.getLine() + 1)
                + ", column " + (mark.getColumn() + 1)) + ": " + oneLine(error.getProblem()),
                "fix the YAML syntax");
    }

    private static String oneLine(String text) {
        return text == null ? "" : text.strip().replaceAll("\\s+", " ");
    }

    /**
     * The YAML error a file holds, or null for a file that parses or that
     * Spring reads as no YAML: by the loader seen to read it, else by its name.
     *
     * 日本語
     * ファイルの YAML エラーを返す。正しく解析できる場合や Spring が YAML と
     * して読まない場合は null。読み取ったローダーを確認できればそれに従い、不明なら名前で判断する。
     */
    private static MarkedYAMLException yamlError(Path file, Set<Format> formats) {
        String name = file.getFileName().toString();
        if (formats.isEmpty() ? !name.endsWith(".yml") && !name.endsWith(".yaml")
                : !formats.contains(Format.YAML)) {
            return null;
        }
        // Read within bounds: a file Spring did not get to may hold an alias
        // that Spring's own loader would follow without end.
        //
        // 日本語
        // 読み取りには上限を設ける。Spring が読み取りに到達しなかったファイルには、
        // Spring 自身のローダーではたどり終わらないエイリアスが含まれ得る。
        try (Reader reader = new UnicodeReader(Files.newInputStream(file))) {
            // Each document is built as it is reached.
            //
            // 日本語
            // 各 YAML 文書は、読み取りがその文書に達した時点で構築される。
            Iterator<Object> documents = yaml(true).loadAll(reader).iterator();
            while (documents.hasNext()) {
                documents.next();
            }
            return null;
        } catch (RuntimeException error) {
            return cause(error, MarkedYAMLException.class);
        } catch (IOException | StackOverflowError error) {
            // A key that holds a deep chain of aliases overflows as it is hashed.
            //
            // 日本語
            // 深いエイリアスの連鎖を持つキーは、ハッシュ計算時にスタックがあふれる。
            return null;
        }
    }
}
