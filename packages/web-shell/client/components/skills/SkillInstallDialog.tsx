import { useEffect, useState } from 'react';
import { AlertCircleIcon, UploadIcon } from 'lucide-react';
import type {
  DaemonSkillInstallRequest,
  DaemonSkillScope,
  DaemonSkillArchiveInstallRequest,
  DaemonSkillArchiveInstallResult,
  DaemonSkillInstallAttempt,
  DaemonSkillMutationResult,
  DaemonCapabilities,
} from '@qwen-code/sdk/daemon';
import { DaemonSkillInstallError } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Spinner } from '../ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';

// 【補足】このファイルの役割: スキルをインストールするモーダルダイアログ SkillInstallDialog。
// インストール元は 3 種類（GitHub の URL、デーモン側のローカルフォルダー、ZIP ファイル）。
// - ZIP で、デーモンが 'skill_archive_install' 機能を持つ場合（props.archive あり）:
//   ZIP をバイナリのまま archive.install() でアップロードする新方式。通信断・タイムアウト時は
//   attemptId（試行 ID）で結果を後から照会できる（PendingInstall）。
// - それ以外: base64 化した ZIP、または GitHub/フォルダー指定を onInstall() に渡す旧方式。
// 主な呼び出し元: components/skills/SkillsManagerPage.tsx（「インストール」ボタン）。
// エラーコード → ローカライズ済みメッセージの変換は installErrorMessage() が担う。

type InstallSource = 'github' | 'folder' | 'zip';
// 【補足】旧方式（base64 を JSON 本文に埋め込む）で送れる ZIP の上限バイト数。
// 【推測】base64 化すると約 4/3 倍になるため、7,864,071 × 4/3 ≈ 10 MiB の JSON 本文上限に収まる値。
const MAX_SKILL_ZIP_BYTES = 7_864_071;

// 【補足】インストール失敗時のエラーを利用者向けメッセージに変換する。
// デーモンの HTTP エラー本文（error.body.code）の既知コードごとに対処方法（guidance）を選び、
// サーバーからの詳細（detail）があれば前に付ける。nativeArchive は新方式アーカイブの場合に
// サイズ・エントリ数上限の文言を切り替えるためのフラグ。
// 【補足】`(error as { body?: unknown }).body` は型アサーション（Java のキャストに近いが実行時検査は無い）。
// 直前の `typeof error === 'object'` チェックで安全性を担保している。
function installErrorMessage(
  error: unknown,
  t: ReturnType<typeof useI18n>['t'],
  nativeArchive = false,
): string {
  const body =
    error && typeof error === 'object'
      ? (error as { body?: unknown }).body
      : undefined;
  const code =
    body && typeof body === 'object'
      ? (body as { code?: unknown }).code
      : undefined;
  const detail = extractErrorDetail(error);
  const withDetail = (guidance: string) =>
    detail && detail !== guidance ? `${detail}\n\n${guidance}` : guidance;

  if (code === 'invalid_skill_source')
    return withDetail(t('skills.install.error.invalidSource'));
  if (code === 'invalid_skill_scope')
    return withDetail(t('skills.install.error.invalidScope'));
  if (code === 'invalid_skill_name')
    return withDetail(t('skills.install.error.invalidName'));
  if (code === 'skill_manifest_missing')
    return withDetail(t('skills.install.error.manifestMissing'));
  if (code === 'invalid_skill_manifest') {
    return withDetail(
      t(
        detail ===
          'Failed to parse skill file: Invalid format: missing YAML frontmatter'
          ? 'skills.install.error.frontmatter'
          : 'skills.install.error.invalidManifest',
      ),
    );
  }
  if (code === 'skill_name_mismatch')
    return withDetail(t('skills.install.error.nameMismatch'));
  if (code === 'unsafe_skill_path')
    return withDetail(t('skills.install.error.unsafePath'));
  if (code === 'invalid_skill_package')
    return withDetail(t('skills.install.error.invalidPackage'));
  if (code === 'skill_package_too_large')
    return withDetail(
      t(
        nativeArchive
          ? 'skills.install.error.archivePackageTooLarge'
          : 'skills.install.error.packageTooLarge',
      ),
    );
  if (code === 'skill_too_many_files')
    return withDetail(
      t(
        nativeArchive
          ? 'skills.install.error.archiveEntries'
          : 'skills.install.error.tooManyFiles',
      ),
    );
  if (code === 'invalid_skill_folder')
    return withDetail(t('skills.install.error.invalidFolder'));
  if (code === 'github_api_failed' || code === 'github_skill_download_failed')
    return withDetail(t('skills.install.error.githubFailed'));
  if (code === 'skill_not_found')
    return withDetail(t('skills.install.error.notFound'));
  if (code === 'token_required')
    return withDetail(t('skills.install.error.authentication'));
  if (code === 'untrusted_workspace')
    return withDetail(t('skills.install.error.untrusted'));
  return detail || t('skills.install.failed');
}

// 【補足】archive が undefined なら旧方式のみ。指定時は新方式アーカイブインストール用のコールバック群:
// install（アップロード）、lookup（attemptId で結果照会）、committed（成功後の後処理。一覧再読み込み等）。
interface SkillInstallDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInstall: (request: DaemonSkillInstallRequest) => Promise<void>;
  archive?: {
    limits?: DaemonCapabilities['limits'];
    install(
      request: DaemonSkillArchiveInstallRequest,
      scope: DaemonSkillScope,
    ): Promise<DaemonSkillArchiveInstallResult>;
    lookup(
      scope: DaemonSkillScope,
      attemptId: string,
    ): Promise<DaemonSkillInstallAttempt | undefined>;
    committed(result: DaemonSkillMutationResult): Promise<void>;
  };
}

// 【補足】結果が不明なまま終わった新方式インストールの試行。「結果を確認」ボタンで lookup を再実行する。
interface PendingInstall {
  attemptId: string;
  lookup(attemptId: string): Promise<DaemonSkillInstallAttempt | undefined>;
  committed(result: DaemonSkillMutationResult): Promise<void>;
}

// 【補足】File を base64 文字列に変換する。String.fromCharCode(...) に巨大配列を一度に展開すると
// 引数の数の上限でスタックあふれ（RangeError）になるため、0x8000（32KiB）ずつ区切って文字列化する。
async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export function SkillInstallDialog({
  open,
  onOpenChange,
  onInstall,
  archive,
}: SkillInstallDialogProps) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [scope, setScope] = useState<DaemonSkillScope>('workspace');
  const [source, setSource] = useState<InstallSource>('github');
  const [githubUrl, setGithubUrl] = useState('');
  const [folderPath, setFolderPath] = useState('');
  const [zip, setZip] = useState<File | null>(null);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resultNotice, setResultNotice] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingInstall | null>(null);
  const [controller, setController] = useState<AbortController | null>(null);
  // 【補足】controller は新方式アップロード中の中断用 AbortController。この effect のクリーンアップで、
  // controller が差し替わる時やダイアログのアンマウント時に進行中のアップロードを中断する。
  useEffect(() => () => controller?.abort(), [controller]);

  function reset() {
    setName('');
    setScope('workspace');
    setSource('github');
    setGithubUrl('');
    setFolderPath('');
    setZip(null);
    setError(null);
    setResultNotice(null);
    setPending(null);
  }

  // 【補足】新方式インストールがデーモン側で確定（committed）した後の処理。complete() で後処理
  // （SkillsManagerPage の completeArchiveInstall）を行い、成功ならダイアログを閉じる。後処理だけが
  // 失敗した場合は「インストール自体は成功したが有効化で警告」としてダイアログに表示する。
  async function committed(
    result: DaemonSkillMutationResult,
    complete: PendingInstall['committed'],
  ) {
    setController(null);
    setPending(null);
    try {
      await complete(result);
      onOpenChange(false);
      reset();
    } catch (error) {
      setResultNotice(
        t('skills.install.succeeded', { name: result.skillName }),
      );
      setError(
        t('skills.install.activationWarning', {
          detail: extractErrorDetail(error),
        }),
      );
    }
  }

  // 【補足】結果不明の試行をデーモンに照会する。受領情報（receipt）の state ごとの扱い:
  // - committed: 成功。committed() へ
  // - not_committed / recovery_required: 失敗が確定。エラーと残存パス（retainedPaths）を表示
  // - running / 不明: まだ分からないので通知だけ表示し、再確認を待つ
  async function checkResult(attempt: PendingInstall) {
    setInstalling(true);
    setError(null);
    setResultNotice(t('skills.install.checkingResult'));
    try {
      const receipt = await attempt.lookup(attempt.attemptId);
      if (receipt?.state === 'committed' && receipt.result) {
        await committed(receipt.result, attempt.committed);
      } else if (
        receipt?.state === 'not_committed' ||
        receipt?.state === 'recovery_required'
      ) {
        setPending(null);
        setResultNotice(null);
        setError(
          [
            t(
              receipt.state === 'recovery_required'
                ? 'skills.install.recoveryRequired'
                : 'skills.install.notCommitted',
            ),
            receipt.error?.message,
            ...(receipt.error?.retainedPaths ?? []),
          ]
            .filter(Boolean)
            .join('\n'),
        );
      } else {
        setResultNotice(
          t(
            receipt?.state === 'running'
              ? 'skills.install.stillRunning'
              : 'skills.install.resultUnknown',
          ),
        );
      }
    } catch {
      setResultNotice(t('skills.install.resultUnknown'));
    } finally {
      setInstalling(false);
    }
  }

  // 【補足】「インストール」ボタンの処理。手順:
  // 1. 入力検証（名前・URL・パス・ZIP の有無）。不足なら Error を投げ、catch でメッセージ表示
  // 2. ZIP かつ新方式が使えるなら、サイズ上限を確認して archive.install() でアップロード。
  //    ステータス不明・5xx・408（タイムアウト）・499（クライアント切断）の場合は、デーモン側で
  //    完了している可能性があるため PendingInstall として結果照会に切り替える
  // 3. それ以外は旧方式の source を組み立てて onInstall() を呼ぶ
  async function submit() {
    setInstalling(true);
    setError(null);
    setResultNotice(null);
    try {
      if (!name.trim()) throw new Error(t('skills.install.error.nameRequired'));
      let installSource: DaemonSkillInstallRequest['source'];
      if (source === 'github') {
        if (!githubUrl.trim())
          throw new Error(t('skills.install.error.githubRequired'));
        installSource = { type: 'github', url: githubUrl.trim() };
      } else if (source === 'folder') {
        if (!folderPath.trim())
          throw new Error(t('skills.install.error.folderRequired'));
        installSource = { type: 'folder', path: folderPath.trim() };
      } else {
        if (!zip) throw new Error(t('skills.install.selectZip'));
        if (archive) {
          const maxBytes =
            archive.limits?.maxSkillArchiveBytes ?? 50 * 1024 * 1024;
          if (zip.size > maxBytes)
            throw new Error(
              t('skills.install.error.archiveTooLarge', {
                limit: maxBytes / 1024 / 1024,
              }),
            );
          // 【補足】await を跨いでも値が変わらないよう、現時点の archive と scope をローカル定数に固定する。
          const activeArchive = archive;
          const activeScope = scope;
          const activeController = new AbortController();
          setController(activeController);
          try {
            const result = await activeArchive.install(
              { name: name.trim(), data: zip, signal: activeController.signal },
              activeScope,
            );
            await committed(result, activeArchive.committed);
          } catch (error) {
            setController(null);
            if (
              error instanceof DaemonSkillInstallError &&
              (error.status === undefined ||
                error.status >= 500 ||
                error.status === 408 ||
                error.status === 499)
            ) {
              const attempt: PendingInstall = {
                attemptId: error.attemptId,
                lookup: (id) => activeArchive.lookup(activeScope, id),
                committed: activeArchive.committed,
              };
              setPending(attempt);
              await checkResult(attempt);
            } else throw error;
          }
          return;
        }
        if (zip.size > MAX_SKILL_ZIP_BYTES) {
          throw new Error(t('skills.install.error.zipUpgrade'));
        }
        installSource = {
          type: 'zip',
          contentBase64: await fileToBase64(zip),
        };
      }
      await onInstall({ name: name.trim(), scope, source: installSource });
      onOpenChange(false);
      reset();
    } catch (installError) {
      setError(
        installErrorMessage(installError, t, source === 'zip' && !!archive),
      );
    } finally {
      setInstalling(false);
      setController(null);
    }
  }

  // 【補足】描画上のポイント:
  // - インストール中は onOpenChange を無視してダイアログを閉じさせない。外側クリックでも閉じない
  // - 結果照会待ち（pending）中は入力欄を無効化し、「確認を中止」「結果を確認」ボタンを表示する
  // - アップロード中（controller あり）は左のボタンが「リクエストを取消」になり、abort() を呼ぶ
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (installing) return;
        onOpenChange(nextOpen);
        if (!nextOpen && !pending) reset();
      }}
    >
      <DialogContent
        className="max-h-[calc(100dvh_-_2rem_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-lg"
        showCloseButton={false}
        onPointerDownOutside={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{t('skills.install.title')}</DialogTitle>
          <DialogDescription>
            {t('skills.install.description')}
            <span className="mt-2 block">
              {source === 'zip' && archive
                ? t('skills.install.archiveHelp', {
                    compressed:
                      (archive.limits?.maxSkillArchiveBytes ??
                        50 * 1024 * 1024) /
                      1024 /
                      1024,
                    expanded:
                      (archive.limits?.maxSkillArchiveExpandedBytes ??
                        200 * 1024 * 1024) /
                      1024 /
                      1024,
                    entries: archive.limits?.maxSkillArchiveEntries ?? 4096,
                    manifest:
                      (archive.limits?.maxSkillArchiveManifestBytes ??
                        32 * 1024 * 1024) /
                      1024 /
                      1024,
                  })
                : t(
                    source === 'zip'
                      ? 'skills.install.legacyZipHelp'
                      : 'skills.install.legacyHelp',
                  )}
            </span>
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          {resultNotice ? (
            <Alert>
              <AlertDescription>{resultNotice}</AlertDescription>
            </Alert>
          ) : null}
          {error ? (
            <Alert variant="destructive">
              <AlertCircleIcon />
              <AlertDescription className="min-w-0 whitespace-pre-wrap break-words">
                {error}
              </AlertDescription>
            </Alert>
          ) : null}
          <label className="grid gap-2 text-sm font-medium">
            {t('skills.install.name')}
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="my-skill"
              disabled={installing || pending !== null}
            />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {t('skills.install.scope')}
            <Select
              value={scope}
              onValueChange={(value) => setScope(value as DaemonSkillScope)}
              disabled={installing || pending !== null}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="workspace">
                  {t('skills.install.scope.workspace')}
                </SelectItem>
                <SelectItem value="global">
                  {t('skills.install.scope.global')}
                </SelectItem>
              </SelectContent>
            </Select>
          </label>
          <Tabs
            value={source}
            onValueChange={(value) => setSource(value as InstallSource)}
          >
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger
                value="github"
                disabled={installing || pending !== null}
              >
                GitHub
              </TabsTrigger>
              <TabsTrigger
                value="folder"
                disabled={installing || pending !== null}
              >
                {t('skills.install.folder')}
              </TabsTrigger>
              <TabsTrigger
                value="zip"
                disabled={installing || pending !== null}
              >
                ZIP
              </TabsTrigger>
            </TabsList>
            <TabsContent value="github" className="pt-3">
              <label className="grid gap-2 text-sm font-medium">
                {t('skills.install.githubUrl')}
                <Input
                  type="url"
                  value={githubUrl}
                  onChange={(event) => setGithubUrl(event.target.value)}
                  placeholder="https://github.com/owner/repo/blob/main/skill/SKILL.md"
                  disabled={installing || pending !== null}
                />
              </label>
            </TabsContent>
            <TabsContent value="folder" className="pt-3">
              <label className="grid gap-2 text-sm font-medium">
                {t('skills.install.folderPath')}
                <Input
                  value={folderPath}
                  onChange={(event) => setFolderPath(event.target.value)}
                  placeholder="/absolute/path/to/my-skill"
                  disabled={installing || pending !== null}
                />
              </label>
            </TabsContent>
            <TabsContent value="zip" className="pt-3">
              <div className="grid gap-2">
                <Input
                  type="file"
                  accept=".zip,application/zip"
                  onChange={(event) => {
                    const file = event.target.files?.[0] ?? null;
                    setZip(file);
                    if (file) {
                      setName(
                        (currentName) =>
                          currentName || file.name.replace(/\.zip$/i, ''),
                      );
                    }
                  }}
                  disabled={installing || pending !== null}
                />
                {zip ? (
                  <div className="text-xs text-muted-foreground">
                    {t('skills.install.zipSelected', { name: zip.name })}
                  </div>
                ) : null}
              </div>
            </TabsContent>
          </Tabs>
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => {
              if (controller) {
                controller.abort();
                return;
              }
              onOpenChange(false);
              if (!pending) reset();
            }}
            disabled={installing && !controller}
          >
            {t(
              controller
                ? 'skills.install.cancelRequest'
                : pending
                  ? 'common.close'
                  : 'common.cancel',
            )}
          </Button>
          {pending ? (
            <Button
              variant="ghost"
              disabled={installing}
              onClick={() => {
                reset();
                setResultNotice(t('skills.install.stoppedChecking'));
              }}
            >
              {t('skills.install.stopChecking')}
            </Button>
          ) : null}
          {pending ? (
            <Button
              onClick={() => void checkResult(pending)}
              disabled={installing}
            >
              {installing ? <Spinner data-icon="inline-start" /> : null}
              {t('skills.install.checkResult')}
            </Button>
          ) : null}
          <Button
            onClick={() => void submit()}
            disabled={installing || pending !== null}
          >
            {installing ? (
              <Spinner data-icon="inline-start" />
            ) : (
              <UploadIcon data-icon="inline-start" />
            )}
            {t('skills.install.action')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
