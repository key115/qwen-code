// 【補足】このファイルの役割: 任意の URL（主にローカルで起動した開発サーバー）を Web Shell 内でライブ表示する
// 「Web プレビュー」パネル。アドレス入力欄、再読み込み、デスクトップ/モバイル表示幅の切り替え、外部ブラウザで開くボタンを持つ。
// - artifacts/ArtifactPanel.tsx から描画され、状態（WebPreviewState）は親が保持する（制御コンポーネント）。
// - URL の検証と iframe 用ラッパー HTML の生成は web-preview.ts（parseWebPreviewUrl / webPreviewDocument）に委譲。
// - 保存済みスナップショットの表示は SavedWebPreview.tsx 側の担当。
import { useEffect, useState } from 'react';
import {
  ArrowUpRightIcon,
  GlobeIcon,
  MonitorIcon,
  RotateCwIcon,
  SmartphoneIcon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  parseWebPreviewUrl,
  webPreviewDocument,
  type WebPreviewState,
} from './web-preview';

export function WebPreviewPanel({
  state,
  onChange,
}: {
  state: WebPreviewState;
  onChange: (state: WebPreviewState) => void;
}) {
  const { t } = useI18n();
  // 【補足】baseUrl はデーモンの URL。Web Shell 自身（window.location.href）と合わせて
  // 「プレビューに読み込ませてはいけない origin」として parseWebPreviewUrl に渡す。
  const { baseUrl } = useWorkspace();
  const openExternal = useExternalLinkOpener();
  // 【補足】address: 入力欄の編集中の文字列（確定前）。invalid: 送信時の検証失敗フラグ。
  // revision: iframe の key に含め、増やすと iframe を作り直して再読み込みする。
  const [address, setAddress] = useState(state.url);
  const [invalid, setInvalid] = useState(false);
  const [revision, setRevision] = useState(0);
  // 【補足】親から渡された確定済み URL を毎回検証する。不正なら undefined となり iframe は表示しない。
  const url = parseWebPreviewUrl(state.url, window.location.href, baseUrl);
  // 【補足】親側で URL が変わった（別の場所から開かれた等）ら入力欄を同期し、エラー表示を消す。
  useEffect(() => {
    setAddress(state.url);
    setInvalid(false);
  }, [state.url]);

  // 【補足】描画構成:
  // 1. フォーム送信時（Enter / 開くボタン）に入力を検証し、OK なら正規化した href を親へ onChange で通知。
  //    event.preventDefault() でブラウザ標準のフォーム送信（ページ遷移）を止める。
  // 2. ツールバー: 再読み込み、表示幅切り替え（`as const` で配列要素をリテラル型 'desktop' | 'mobile' に固定）、
  //    外部ブラウザで開くリンク（useExternalLinkOpener でデスクトップアプリ等の環境差を吸収）。
  // 3. 本体: 有効な URL があれば webPreviewDocument() のラッパー HTML を srcDoc に入れた iframe、無ければ空状態。
  return (
    <section
      className="flex h-full min-h-0 flex-col gap-3 bg-background text-foreground"
      data-web-shell-web-preview
      aria-label={t('webPreview.title')}
    >
      <form
        className="flex shrink-0 gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const next = parseWebPreviewUrl(
            address,
            window.location.href,
            baseUrl,
          );
          setInvalid(!next);
          if (!next) return;
          setAddress(next.href);
          setRevision((value) => value + 1);
          onChange({ ...state, url: next.href });
        }}
      >
        <Input
          aria-label={t('webPreview.address')}
          aria-invalid={invalid || (!!state.url && !url)}
          placeholder="http://localhost:3000"
          value={address}
          onChange={(event) => {
            setAddress(event.target.value);
            setInvalid(false);
          }}
          autoComplete="off"
          spellCheck={false}
        />
        <Button type="submit">{t('webPreview.open')}</Button>
      </form>
      {invalid || (state.url && !url) ? (
        <p role="alert" className="text-sm text-destructive">
          {t('webPreview.invalidUrl')}
        </p>
      ) : null}
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={!url}
          title={t('webPreview.refresh')}
          aria-label={t('webPreview.refresh')}
          onClick={() => setRevision((value) => value + 1)}
        >
          <RotateCwIcon />
        </Button>
        {(['desktop', 'mobile'] as const).map((viewport) => (
          <Button
            key={viewport}
            type="button"
            variant={state.viewport === viewport ? 'secondary' : 'ghost'}
            size="icon"
            aria-pressed={state.viewport === viewport}
            title={t(`webPreview.${viewport}`)}
            aria-label={t(`webPreview.${viewport}`)}
            onClick={() => onChange({ ...state, viewport })}
          >
            {viewport === 'desktop' ? <MonitorIcon /> : <SmartphoneIcon />}
          </Button>
        ))}
        {url && (
          <Button asChild variant="ghost" size="sm" className="ml-auto">
            <a
              href={url.href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => openExternal(event, url.href)}
            >
              <ArrowUpRightIcon />
              {t('webPreview.external')}
            </a>
          </Button>
        )}
      </div>
      {url ? (
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-muted">
          <iframe
            key={`${url.href}:${revision}`}
            title={t('webPreview.frame')}
            className="mx-auto block h-full border-0 bg-white"
            style={{ width: state.viewport === 'mobile' ? 390 : '100%' }}
            referrerPolicy="no-referrer"
            srcDoc={webPreviewDocument(url, t('webPreview.page'))}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          <GlobeIcon className="size-8" />
          <p>{t('webPreview.empty')}</p>
        </div>
      )}
      {url && (
        <p className="shrink-0 text-xs text-muted-foreground">
          {t('webPreview.live')}
        </p>
      )}
      <p className="shrink-0 text-xs text-muted-foreground">
        {t(url ? 'webPreview.fallback' : 'webPreview.reachable')}
      </p>
    </section>
  );
}
