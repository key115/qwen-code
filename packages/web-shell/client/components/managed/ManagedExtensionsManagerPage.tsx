// 【補足】このファイルの役割: マネージドエージェント（Java 製 managed-agent-server 等）側で
// 管理される「拡張機能（extension）パッケージ」と「スキル（skills）」を一覧・選択・適用・公開・
// 設定するための Web Shell 管理画面コンポーネント。
// - 呼び出し元: components/extensions/ExtensionsManagerPage.tsx が props.managed を持つ場合にこの
//   コンポーネントへ委譲する（view='skills' でスキル専用表示にもなる）。
// - 通信はすべて provider.extensions（managed-agent-provider.ts の ManagedAgentProvider['extensions']）
//   経由。実装は java-managed-agent-provider.ts 側。
// - 子コンポーネント: ManagedExtensionInstaller（新規インストール/MCP 編集）、
//   ManagedRuntimeSkillsImporter（実行中セッションのスキル取り込み）。
// - 「適用（apply）」中のリクエストは sessionStorage に保存し、リロード後も同じ冪等キー
//   （idempotency key）で再試行できるようにしている。
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeftIcon, RefreshCwIcon } from 'lucide-react';
import { useOptionalWorkspace } from '../../daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import { Card, CardHeader, CardTitle, CardContent } from '../ui/card';
import { Input } from '../ui/input';
import { Alert, AlertDescription } from '../ui/alert';
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '../ui/select';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '../ui/dialog';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { ManagedSessionSkills } from './managed-agent-provider';
import { isManagedExtensionApplyRejected } from './managed-extension-install';
import type {
  ManagedExtensionCatalog,
  ManagedExtensionPin,
  ManagedExtensionSelection,
  ManagedExtensionSnapshot,
  ManagedExtensionManifest,
  ManagedExtensionInspection,
} from './managed-extension-types';
import { isManagedExtensionPins } from './managed-extension-types';
import {
  getManagedClientId,
  managedRequestId,
} from './managed-session-storage';
import { ManagedExtensionInstaller } from './ManagedExtensionInstaller';
import { ManagedRuntimeSkillsImporter } from './ManagedRuntimeSkillsImporter';

// 【補足】props の意味:
// - provider: マネージドエージェントとの通信窓口。extensions が未実装なら「未サポート」表示になる。
// - workspaceId / sessionId: 対象のワークスペースとセッション。どちらか欠けると選択を促す表示のみ。
// - view: 'extensions'（既定）は全拡張、'skills' は skills コンポーネントを含む拡張だけに絞り込む。
//   TypeScript の文字列リテラルのユニオン型で、Java の enum に近い役割。
export interface ManagedExtensionsManagerPageProps {
  provider: ManagedAgentProvider;
  workspaceId?: string;
  sessionId?: string;
  onClose: () => void;
  view?: 'extensions' | 'skills';
}

// 【補足】2 つのピン（拡張 ID・パッケージリビジョン・ダイジェスト・設定リビジョンの組）が同一かを
// JSON 文字列化して比較する簡易な深い等価判定。キー順が同じ前提（同じ API 由来）で成り立つ。
function samePin(a: ManagedExtensionPin, b: ManagedExtensionPin) {
  return JSON.stringify(a) === JSON.stringify(b);
}
// 【補足】送信済み（または送信中）で結果未確定の「適用」リクエスト。key は冪等キーで、同じ key で
// 再送すればサーバー側で二重適用されない。sessionStorage に JSON で保存される。
interface PendingApply {
  selection: ManagedExtensionSelection;
  key: string;
}

export function ManagedExtensionsManagerPage({
  provider,
  workspaceId,
  sessionId,
  onClose,
  view = 'extensions',
}: ManagedExtensionsManagerPageProps) {
  const { t } = useI18n();
  const daemon = useOptionalWorkspace();
  const management = provider.extensions;
  const [catalog, setCatalog] = useState<ManagedExtensionCatalog>();
  const [snapshot, setSnapshot] = useState<ManagedExtensionSnapshot>();
  const [selection, setSelection] = useState<ManagedExtensionPin[]>([]);
  const [staticSkills, setStaticSkills] = useState<ManagedSessionSkills>();
  const [pending, setPending] = useState<PendingApply>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [source, setSource] = useState('');
  const [ref, setRef] = useState('');
  const [target, setTarget] = useState('linux:x64');
  const [updateId, setUpdateId] = useState('new');
  const [settings, setSettings] = useState<{
    id: string;
    revision: number;
    entries: Array<{ key: string; value: string }>;
  }>();
  const [inspection, setInspection] = useState<{
    extensionId: string;
    value: ManagedExtensionInspection;
  }>();
  const [editing, setEditing] = useState<{
    extensionId: string;
    inspection: ManagedExtensionInspection;
  }>();
  // 【補足】generation は「世代番号」。対象セッションが切り替わるたびに増やし、古い非同期処理の
  // 結果が新しい画面状態を上書きしないよう、完了時に current === generation.current を確認する。
  // request は実行中リクエストの AbortController（中断用）。
  // publication / settingsSubmission は「同じ入力内容（identity）なら同じ冪等キーを再利用する」ための
  // 記録で、失敗後の再送でもサーバー側の重複作成を防ぐ。
  const generation = useRef(0);
  const request = useRef<AbortController | undefined>(undefined);
  const publication = useRef<{ identity: string; key: string } | undefined>(
    undefined,
  );
  const settingsSubmission = useRef<
    { identity: string; key: string } | undefined
  >(undefined);
  const clientId = getManagedClientId(
    management?.storageScope ?? 'managed-extensions',
  );
  const storageKey =
    management?.storageScope && workspaceId && sessionId
      ? `managed-extension-apply:${management.storageScope}:${workspaceId}:${sessionId}`
      : undefined;
  // 【補足】blocked: 拡張の適用操作（operation）が進行中、または recoverPrevious（以前の構成への
  // 復旧）が失敗した状態。この間は選択変更・適用ボタンを無効化し、「続行」ボタンを表示する。
  const blocked =
    !!snapshot?.operation &&
    (!['active', 'failed'].includes(snapshot.operation.state) ||
      (snapshot.operation.mode === 'recoverPrevious' &&
        snapshot.operation.state === 'failed'));

  // 【補足】load: カタログ（ワークスペースで公開済みの拡張一覧）・スナップショット（セッションに
  // 適用中/要求中の拡張）・（skills 表示時のみ）静的スキル一覧を Promise.all で並列取得する。
  // スキル一覧の失敗は then の第 2 引数で { failed: true } に変換し、全体を失敗させずエラー表示だけ出す。
  // 取得後に世代や中断（signal.aborted）を確認し、古い結果は捨てる。
  // 選択状態は、適用操作が進行中なら「要求中の拡張（requestedExtensions）」、そうでなければ
  // 「現在有効な拡張（extensions）」で初期化する。
  const load = useCallback(
    async (signal: AbortSignal, current: number) => {
      if (!workspaceId || !sessionId) return;
      const [nextCatalog, nextSnapshot, nextSkills] = await Promise.all([
        management?.list(workspaceId, { clientId, signal }),
        management?.query(sessionId, { clientId, signal }),
        view === 'skills' && provider.skills
          ? provider.skills.list(sessionId, { clientId, signal }).then(
              (value) => ({ value }),
              () => ({ failed: true as const }),
            )
          : Promise.resolve(undefined),
      ]);
      if (current !== generation.current || signal.aborted) return;
      setCatalog(nextCatalog);
      setSnapshot(nextSnapshot);
      if (nextSkills && 'failed' in nextSkills) setError(true);
      else setStaticSkills(nextSkills?.value);
      setSelection(
        nextSnapshot?.operation
          ? nextSnapshot.requestedExtensions
          : (nextSnapshot?.extensions ?? []),
      );
    },
    [management, workspaceId, sessionId, clientId, provider, view],
  );

  // 【補足】対象（load の依存値や storageKey）が変わるたびに実行される初期化処理:
  // 1. 世代番号を進め、表示状態をすべてリセットする。
  // 2. sessionStorage に未確定の適用リクエストがあれば、形式を検証して pending に復元する
  //    （不正なら削除）。
  // 3. load() で最新状態を取得する。
  // クリーンアップ（return の関数）でリクエストを中断し、世代を進めて結果を無効化する。
  useEffect(() => {
    const current = ++generation.current;
    const controller = new AbortController();
    request.current = controller;
    setCatalog(undefined);
    setSnapshot(undefined);
    setStaticSkills(undefined);
    setSelection([]);
    setSettings(undefined);
    setInspection(undefined);
    setEditing(undefined);
    setPending(undefined);
    setError(false);
    publication.current = undefined;
    settingsSubmission.current = undefined;
    setBusy(true);
    if (storageKey) {
      try {
        const raw = sessionStorage.getItem(storageKey);
        if (raw) {
          const saved = JSON.parse(raw) as PendingApply;
          if (
            saved.key &&
            isManagedExtensionPins(saved.selection?.extensions) &&
            Number.isSafeInteger(saved.selection.expectedConfigRevision) &&
            true
          )
            setPending(saved);
          else sessionStorage.removeItem(storageKey);
        }
      } catch {
        /* Storage is optional. */
        // （訳）ストレージは任意機能（埋め込み先で無効化されていても動作を続ける）。
      }
    }
    void load(controller.signal, current)
      .catch(() => {
        if (!controller.signal.aborted && current === generation.current)
          setError(true);
      })
      .finally(() => {
        if (current === generation.current) setBusy(false);
      });
    return () => {
      controller.abort();
      request.current?.abort();
      generation.current = current + 1;
    };
  }, [load, storageKey]);

  // 【補足】run: ボタン操作の共通ラッパー。busy 中は二重実行しない。直前のリクエストを中断して
  // 新しい AbortController を作り、action 実行後（refresh=true なら）一覧を再読み込みする。
  // 例外はまとめて error フラグに変換する（詳細メッセージは出さない）。
  const run = async (
    action: (signal: AbortSignal) => Promise<void>,
    refresh = true,
  ) => {
    if (busy) return;
    const current = generation.current;
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setBusy(true);
    setError(false);
    try {
      await action(controller.signal);
      if (
        refresh &&
        !controller.signal.aborted &&
        current === generation.current
      )
        await load(controller.signal, current);
    } catch {
      if (!controller.signal.aborted && current === generation.current)
        setError(true);
    } finally {
      if (current === generation.current) setBusy(false);
    }
  };
  // 【補足】apply: 選択した拡張セットをセッションに適用する。
  // 1. pending（未確定の前回リクエスト）があればそれを再送、無ければ新しい冪等キーと
  //    expectedConfigRevision（楽観的排他制御用の期待リビジョン）で入力を作る。
  // 2. 送信前に sessionStorage へ保存（リロードしても再試行できるように）。
  // 3. サーバーが「不正リクエスト」または「リビジョン競合」で拒否した場合
  //    （isManagedExtensionApplyRejected）は、再送しても無意味なので pending を消して再読み込みする。
  // 4. 成功したら pending を消す。
  const apply = () =>
    run(async (signal) => {
      if (!management || !sessionId || !snapshot) return;
      const input = pending ?? {
        key: managedRequestId(),
        selection: {
          expectedConfigRevision: snapshot.revision,
          extensions: selection,
        },
      };
      setPending(input);
      if (storageKey) {
        try {
          sessionStorage.setItem(storageKey, JSON.stringify(input));
        } catch {
          /* Storage is optional. */
          // （訳）ストレージは任意機能。
        }
      }
      const clearPending = () => {
        setPending(undefined);
        if (storageKey) {
          try {
            sessionStorage.removeItem(storageKey);
          } catch {
            /* Storage is optional. */
            // （訳）ストレージは任意機能。
          }
        }
      };
      const current = generation.current;
      try {
        await management.apply(sessionId, input.selection, {
          clientId,
          signal,
          idempotencyKey: input.key,
        });
      } catch (cause) {
        if (
          !signal.aborted &&
          current === generation.current &&
          isManagedExtensionApplyRejected(cause)
        ) {
          clearPending();
          await load(signal, current);
        }
        throw cause;
      }
      if (!signal.aborted && current === generation.current) clearPending();
    });

  // 【補足】画面構成（上から）:
  // - ヘッダー（再読み込み・戻る）とエラー表示
  // - skills 表示時: セッションに組み込みの静的スキル一覧
  // - ManagedExtensionInstaller / ManagedRuntimeSkillsImporter（新規追加・取り込み）
  // - 適用操作の状態バッジと「続行」「復旧」ボタン（resume の第 3 引数 recoverPrevious で切替）
  // - カタログの各拡張カード: チェックボックスで選択（最大 32 件。managed-extension-types.ts の
  //   isManagedExtensionPins の上限と一致）、更新・設定・中身の確認（inspect）ボタン
  // - 「適用」ボタン、ローカルデーモン経由でソースからパッケージを作って公開する「公開」フォーム
  //   （daemon が無いと公開不可。prepareManagedPackage → readPreparedManagedPackage → publish）
  // - 設定ダイアログ: キーは環境変数風の識別子のみ許可・重複不可。値は password 入力で秘匿。
  //   保存すると新しい settingsRevision を選択中のピンに反映する。
  // - 確認（inspection）ダイアログ: スキル・ファイル一覧。MCP サーバー 1 つだけの拡張なら編集可能。
  return (
    <section
      className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto p-4"
      aria-label={t(
        view === 'skills'
          ? 'managed.install.skillsTitle'
          : 'managed.extensions.title',
      )}
    >
      <header className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">
            {t(
              view === 'skills'
                ? 'managed.install.skillsTitle'
                : 'managed.extensions.title',
            )}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t('managed.extensions.description')}
          </p>
        </div>
        <div className="flex gap-2">
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('common.refresh')}
            disabled={busy}
            onClick={() => void run(async () => {})}
          >
            <RefreshCwIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t('common.back')}
            onClick={onClose}
          >
            <ArrowLeftIcon />
          </Button>
        </div>
      </header>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>
            {t('managed.extensions.failedRequest')}
          </AlertDescription>
        </Alert>
      )}
      {view === 'skills' && (
        <>
          <p className="text-sm text-muted-foreground">
            {t('managed.install.staticHelp')}
          </p>
          {staticSkills?.skills.map((skill) => (
            <Card key={skill.name}>
              <CardContent className="grid gap-2 pt-4 text-sm">
                <strong>{skill.name}</strong>
                <Badge variant="outline">
                  {t('managed.install.staticSource')}
                </Badge>
                <p>{skill.description}</p>
              </CardContent>
            </Card>
          ))}
        </>
      )}
      {!workspaceId || !sessionId ? (
        <p>{t('managed.extensions.selectSession')}</p>
      ) : !management ||
        catalog?.supported === false ||
        snapshot?.supported === false ? (
        <p>{t('managed.extensions.unsupported')}</p>
      ) : (
        <>
          {catalog && snapshot && (
            <ManagedExtensionInstaller
              key={`${management.storageScope ?? clientId}:${workspaceId}:${sessionId}:${editing?.extensionId ?? 'new'}`}
              provider={provider}
              workspaceId={workspaceId}
              sessionId={sessionId}
              catalog={catalog}
              snapshot={snapshot}
              editing={editing}
              skillsOnly={view === 'skills'}
              onChanged={() => void run(async () => {})}
              onInstalled={() => setEditing(undefined)}
              onExitEdit={() => setEditing(undefined)}
            />
          )}
          {catalog && snapshot && (
            <ManagedRuntimeSkillsImporter
              key={`runtime:${management.storageScope ?? clientId}:${workspaceId}:${sessionId}`}
              provider={provider}
              workspaceId={workspaceId}
              sessionId={sessionId}
              catalog={catalog}
              snapshot={snapshot}
              onChanged={() => void run(async () => {})}
            />
          )}
          {view !== 'skills' && (
            <p className="text-sm text-muted-foreground">
              {t('managed.install.staticHelp')}
            </p>
          )}
          {snapshot?.operation && (
            <div role="status">
              <Badge>
                {t(`managed.extensions.${snapshot.operation.state}`)}
              </Badge>{' '}
              <span className="text-sm">r{snapshot.revision}</span>
              {blocked && (
                <Button
                  disabled={busy}
                  variant="outline"
                  onClick={() =>
                    void run(async (signal) => {
                      await management.resume(
                        sessionId,
                        snapshot.operation!.operationId,
                        false,
                        { clientId, signal },
                      );
                    })
                  }
                >
                  {t('managed.extensions.continue')}
                </Button>
              )}
              {snapshot.operation.state === 'recovery_required' && (
                <Button
                  disabled={busy}
                  variant="outline"
                  onClick={() =>
                    void run(async (signal) => {
                      await management.resume(
                        sessionId,
                        snapshot.operation!.operationId,
                        true,
                        { clientId, signal },
                      );
                    })
                  }
                >
                  {t('managed.extensions.recover')}
                </Button>
              )}
            </div>
          )}
          <div className="grid gap-3">
            {!catalog?.extensions.length && (
              <p className="text-muted-foreground">
                {t('managed.extensions.empty')}
              </p>
            )}
            {catalog?.extensions
              .filter(
                (entry) =>
                  view !== 'skills' ||
                  entry.manifest.components.includes('skills'),
              )
              .map((entry) => {
                const chosen = selection.find(
                  (pin) => pin.extensionId === entry.pin.extensionId,
                );
                const active = snapshot?.extensions.find(
                  (pin) => pin.extensionId === entry.pin.extensionId,
                );
                return (
                  <Card key={entry.pin.extensionId}>
                    <CardHeader>
                      <CardTitle className="flex items-center gap-3">
                        <input
                          type="checkbox"
                          aria-label={entry.manifest.name}
                          checked={!!chosen}
                          disabled={
                            busy ||
                            blocked ||
                            !!pending ||
                            (!chosen && selection.length >= 32)
                          }
                          onChange={(event) =>
                            setSelection((old) =>
                              event.target.checked &&
                              (old.length < 32 ||
                                old.some(
                                  (pin) =>
                                    pin.extensionId === entry.pin.extensionId,
                                ))
                                ? [
                                    ...old.filter(
                                      (pin) =>
                                        pin.extensionId !==
                                        entry.pin.extensionId,
                                    ),
                                    entry.pin,
                                  ]
                                : event.target.checked
                                  ? old
                                  : old.filter(
                                      (pin) =>
                                        pin.extensionId !==
                                        entry.pin.extensionId,
                                    ),
                            )
                          }
                        />
                        {entry.manifest.name}
                        <Badge variant="secondary">
                          {active && chosen && samePin(active, chosen)
                            ? t('managed.extensions.active')
                            : chosen
                              ? t('managed.extensions.pending')
                              : t('managed.extensions.installed')}
                        </Badge>
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="grid gap-2 text-sm">
                      <p>
                        {entry.manifest.version} ·{' '}
                        {entry.manifest.target.platform}/
                        {entry.manifest.target.arch} ·{' '}
                        {entry.manifest.components.join(', ')}
                      </p>
                      <Badge variant="outline">
                        {t('managed.install.packageSource')}
                      </Badge>
                      <code className="break-all text-xs text-muted-foreground">
                        {entry.pin.packageDigest}
                      </code>
                      <div className="flex gap-2">
                        {management.inspect &&
                          catalog.selfService?.canPublish && (
                            <Button
                              variant="outline"
                              disabled={busy}
                              onClick={() =>
                                void run(async (signal) => {
                                  const value = await management.inspect!(
                                    workspaceId,
                                    entry.pin,
                                    { clientId, signal },
                                  );
                                  if (!signal.aborted)
                                    setInspection({
                                      extensionId: entry.pin.extensionId,
                                      value,
                                    });
                                }, false)
                              }
                            >
                              {t('managed.install.inspect')}
                            </Button>
                          )}
                        {chosen &&
                          chosen.packageRevision !==
                            entry.pin.packageRevision && (
                            <Button
                              disabled={busy || blocked || !!pending}
                              variant="outline"
                              onClick={() =>
                                setSelection((old) =>
                                  old.map((pin) =>
                                    pin.extensionId === entry.pin.extensionId
                                      ? {
                                          ...entry.pin,
                                          ...(pin.settingsRevision === undefined
                                            ? {}
                                            : {
                                                settingsRevision:
                                                  pin.settingsRevision,
                                              }),
                                        }
                                      : pin,
                                  ),
                                )
                              }
                            >
                              {t('managed.extensions.update')}
                            </Button>
                          )}
                        <Button
                          variant="outline"
                          disabled={busy}
                          onClick={() =>
                            void run(async (signal) => {
                              const current = await management.settings(
                                workspaceId,
                                entry.pin.extensionId,
                                { clientId, signal },
                              );
                              if (!signal.aborted)
                                setSettings({
                                  id: entry.pin.extensionId,
                                  revision: current.settingsRevision,
                                  entries: current.configuredKeys.map(
                                    (key) => ({
                                      key,
                                      value: '',
                                    }),
                                  ),
                                });
                            }, false)
                          }
                        >
                          {t('managed.extensions.settings')}
                        </Button>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
          </div>
          <Button
            disabled={busy || !snapshot || blocked || !snapshot.supported}
            onClick={() => void apply()}
          >
            {pending
              ? t('managed.extensions.retry')
              : t('managed.extensions.apply')}
          </Button>
          <Card>
            <CardHeader>
              <CardTitle>{t('managed.extensions.publish')}</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3">
              <Input
                aria-label={t('managed.extensions.source')}
                placeholder={t('managed.extensions.source')}
                value={source}
                onChange={(event) => setSource(event.target.value)}
              />
              <Input
                aria-label={t('managed.extensions.ref')}
                placeholder={t('managed.extensions.ref')}
                value={ref}
                onChange={(event) => setRef(event.target.value)}
              />
              <Select value={target} onValueChange={setTarget}>
                <SelectTrigger aria-label={t('managed.extensions.target')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[
                    'linux:x64',
                    'linux:arm64',
                    'darwin:arm64',
                    'darwin:x64',
                  ].map((value) => (
                    <SelectItem key={value} value={value}>
                      {value.replace(':', '/')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={updateId} onValueChange={setUpdateId}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="new">
                    {t('managed.extensions.new')}
                  </SelectItem>
                  {catalog?.extensions.map((entry) => (
                    <SelectItem
                      key={entry.pin.extensionId}
                      value={entry.pin.extensionId}
                    >
                      {t('managed.extensions.update')}: {entry.manifest.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {!daemon && (
                <p className="text-sm text-muted-foreground">
                  {t('managed.extensions.localPublisher')}
                </p>
              )}
              <Button
                disabled={busy || !daemon || !source.trim()}
                onClick={() =>
                  void run(async (signal) => {
                    const [platform, arch] = target.split(':') as [
                      'linux' | 'darwin',
                      'arm64' | 'x64',
                    ];
                    const prepared = await daemon!.client.prepareManagedPackage(
                      {
                        source: source.trim(),
                        ...(ref ? { ref } : {}),
                        target: { platform, arch },
                        consent: true,
                      },
                      { signal },
                    );
                    const archive =
                      await daemon!.client.readPreparedManagedPackage(
                        prepared.archiveUrl,
                        signal,
                      );
                    const identity = JSON.stringify([
                      workspaceId,
                      updateId,
                      prepared.packageDigest,
                      prepared.manifest,
                    ]);
                    if (publication.current?.identity !== identity)
                      publication.current = {
                        identity,
                        key: managedRequestId(),
                      };
                    await management.publish(
                      workspaceId,
                      updateId === 'new' ? undefined : updateId,
                      prepared.packageDigest,
                      prepared.manifest as ManagedExtensionManifest,
                      archive,
                      {
                        clientId,
                        signal,
                        idempotencyKey: publication.current.key,
                      },
                    );
                    publication.current = undefined;
                  })
                }
              >
                {t('managed.extensions.publish')}
              </Button>
            </CardContent>
          </Card>
        </>
      )}
      {settings && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setSettings(undefined);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t('managed.extensions.settings')}</DialogTitle>
              <DialogDescription>
                {t('managed.extensions.settingsDescription')}
              </DialogDescription>
            </DialogHeader>
            {settings.entries.map((entry, index) => (
              <div className="flex gap-2" key={index}>
                <Input
                  aria-label={t('managed.extensions.key')}
                  value={entry.key}
                  onChange={(event) =>
                    setSettings(
                      (old) =>
                        old && {
                          ...old,
                          entries: old.entries.map((value, position) =>
                            position === index
                              ? { ...value, key: event.target.value }
                              : value,
                          ),
                        },
                    )
                  }
                />
                <Input
                  type="password"
                  autoComplete="new-password"
                  aria-label={t('managed.extensions.value')}
                  value={entry.value}
                  onChange={(event) =>
                    setSettings(
                      (old) =>
                        old && {
                          ...old,
                          entries: old.entries.map((value, position) =>
                            position === index
                              ? { ...value, value: event.target.value }
                              : value,
                          ),
                        },
                    )
                  }
                />
              </div>
            ))}
            <Button
              variant="outline"
              onClick={() =>
                setSettings(
                  (old) =>
                    old && {
                      ...old,
                      entries: [...old.entries, { key: '', value: '' }],
                    },
                )
              }
            >
              {t('managed.extensions.addSetting')}
            </Button>
            <DialogFooter>
              {settings.revision > 0 && (
                <Button
                  variant="outline"
                  disabled={
                    busy ||
                    blocked ||
                    !!pending ||
                    (selection.length >= 32 &&
                      !selection.some((pin) => pin.extensionId === settings.id))
                  }
                  onClick={() => {
                    const entry = catalog?.extensions.find(
                      (item) => item.pin.extensionId === settings.id,
                    );
                    if (!entry) return;
                    setSelection((old) =>
                      old.length >= 32 &&
                      !old.some((pin) => pin.extensionId === settings.id)
                        ? old
                        : [
                            ...old.filter(
                              (pin) => pin.extensionId !== settings.id,
                            ),
                            {
                              ...(old.find(
                                (pin) => pin.extensionId === settings.id,
                              ) ?? entry.pin),
                              settingsRevision: settings.revision,
                            },
                          ],
                    );
                    setSettings(undefined);
                  }}
                >
                  {t('managed.extensions.useSettings')} {settings.revision}
                </Button>
              )}
              <Button
                disabled={
                  busy ||
                  settings.entries.some(
                    (entry) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.key),
                  ) ||
                  new Set(settings.entries.map((entry) => entry.key)).size !==
                    settings.entries.length
                }
                onClick={() =>
                  void run(async (signal) => {
                    const identity = JSON.stringify([
                      workspaceId,
                      settings.id,
                      settings.revision,
                      settings.entries,
                    ]);
                    if (settingsSubmission.current?.identity !== identity)
                      settingsSubmission.current = {
                        identity,
                        key: managedRequestId(),
                      };
                    const saved = await management!.saveSettings(
                      workspaceId!,
                      settings.id,
                      settings.revision,
                      Object.fromEntries(
                        settings.entries.map((entry) => [
                          entry.key,
                          entry.value,
                        ]),
                      ),
                      {
                        clientId,
                        signal,
                        idempotencyKey: settingsSubmission.current.key,
                      },
                    );
                    settingsSubmission.current = undefined;
                    if (!signal.aborted) {
                      setSelection((old) =>
                        old.map((pin) =>
                          pin.extensionId === settings.id
                            ? { ...pin, settingsRevision: saved.revision }
                            : pin,
                        ),
                      );
                      setSettings(undefined);
                    }
                  }, false)
                }
              >
                {t('managed.extensions.saveSettings')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {inspection && (
        <Dialog open onOpenChange={(open) => !open && setInspection(undefined)}>
          <DialogContent className="max-h-[calc(80vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{inspection.value.manifest.name}</DialogTitle>
              <DialogDescription>
                {inspection.value.manifest.components.join(', ')}
              </DialogDescription>
            </DialogHeader>
            {inspection.value.skills.map((skill) => (
              <p key={skill.name}>
                <strong>{skill.name}</strong> {skill.description}
              </p>
            ))}
            <h3 className="text-sm font-medium">
              {t('managed.install.files')}
            </h3>
            <ul className="max-h-60 overflow-auto text-xs">
              {inspection.value.files.map((file) => (
                <li key={file}>
                  <code>{file}</code>
                </li>
              ))}
            </ul>
            {inspection.value.fileCount > inspection.value.files.length && (
              <p>{t('managed.install.truncated')}</p>
            )}
            <DialogFooter>
              {inspection.value.mcpServers.length === 1 &&
                inspection.value.manifest.components.every((component) =>
                  ['mcp', 'settings'].includes(component),
                ) && (
                  <Button
                    onClick={() => {
                      setEditing({
                        extensionId: inspection.extensionId,
                        inspection: inspection.value,
                      });
                      setInspection(undefined);
                    }}
                  >
                    {t('managed.install.editMcp')}
                  </Button>
                )}
              <Button
                variant="outline"
                onClick={() => setInspection(undefined)}
              >
                {t('common.close')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
