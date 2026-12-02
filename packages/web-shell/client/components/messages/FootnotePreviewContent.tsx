// 【補足】このファイルの役割: 脚注プレビューカード（./FootnoteCard.tsx の Popover）の中身を描画する。
// 既定では出典ラベル・タイトルリンク・要約・サムネイル画像を表示する（DefaultFootnoteContent）。
// ホストアプリが mount 関数（../../customization.tsx の WebShellFootnotePreviewMount）を提供した場合は、
// コンテナ DOM 要素をホストに渡して独自の内容を描画させ（MountedFootnoteContent）、
// 出典リンクだけは Web Shell 側が React Portal で差し込む。ホストの描画が失敗・辞退した場合は既定表示に戻す。
// 呼び出し元: ./FootnoteCard.tsx の FootnoteCard。
import {
  createElement,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { Components } from 'react-markdown';
import type {
  WebShellFootnotePreviewHandle,
  WebShellFootnotePreviewInfo,
  WebShellFootnotePreviewMount,
} from '../../customization';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { cssUrlValue } from '../../utils/cssUrlVar';
import knowledgeIcon from '../../assets/icons/knowledge.svg';
import { ErrorBoundary } from '../ErrorBoundary';
import type { FootnotePreview } from './rehype-footnote-cards';

// 【補足】Omit<T, K> は型 T からプロパティ K を除いた型を作るユーティリティ型。
// sourceLink（実際の DOM 要素）はマウント時に追加するので、それ以外の情報だけを PreviewData とする。
type PreviewData = Omit<WebShellFootnotePreviewInfo, 'sourceLink'>;

// 【補足】props: notes=同じトリガーにまとめられた脚注群、index=表示中の脚注の位置、
// mount=ホスト提供の独自描画関数（任意）、linkComponent=Markdown 側で使うリンク描画コンポーネント（任意）。

export function FootnotePreviewContent({
  notes,
  index,
  mount,
  linkComponent,
}: {
  notes: FootnotePreview[];
  index: number;
  mount?: WebShellFootnotePreviewMount;
  linkComponent?: Components['a'];
}) {
  const { t } = useI18n();
  const footnotes = useMemo(
    () => notes.map(({ linkNode: _linkNode, ...footnote }) => footnote),
    [notes],
  );
  // 【補足】タイトルが無ければ「脚注 N」、出典ラベルは source（リンクの title 属性）→ URL のホスト名 →
  // 「脚注 N」の順にフォールバックする。
  const note = notes[index];
  const title = note.title || t('footnotes.note', { number: note.number });
  let hostname: string | undefined;
  try {
    hostname = note.href ? new URL(note.href).hostname : undefined;
  } catch {
    // Relative links and anchors have no source hostname.
    // 相対リンクやページ内アンカーには出典のホスト名が無い（new URL が例外を投げるので無視する）。
  }
  const sourceLabel =
    note.source || hostname || t('footnotes.note', { number: note.number });
  // 【補足】ホストへ渡す情報。useMemo で参照を安定させ、内容が変わらない限り同じオブジェクトを使う
  // （下の ErrorBoundary の resetKeys や MountedFootnoteContent の effect 依存に使われるため、
  // 毎回新しいオブジェクトにすると無駄な再マウント・エラー状態のリセットが起きる）。
  const info = useMemo<PreviewData>(
    () => ({
      footnotes,
      footnote: footnotes[index],
      index,
      title,
      sourceLabel,
    }),
    [footnotes, index, title, sourceLabel],
  );
  // 【補足】ホスト名 citation.invalid は「実在しない引用用の識別 URL」（.invalid は RFC で予約された
  // 決して解決されないドメイン。e2e/footnote-citation-demo.tsx でナレッジ参照の符号化に使われている）。
  // そうした URL は遷移先が無いのでリンクにしない。
  const sourceLink = (
    <FootnoteSourceLink
      note={note}
      title={title}
      navigable={!!note.href && hostname !== 'citation.invalid'}
      linkComponent={linkComponent}
    />
  );
  const fallback = (
    <DefaultFootnoteContent
      note={note}
      sourceLabel={sourceLabel}
      sourceLink={sourceLink}
    />
  );
  // 【補足】mount が無ければ既定表示。ある場合はホストのコードが例外を投げても既定表示に落ちるよう
  // ErrorBoundary（React の描画時例外を捕捉する境界コンポーネント）で包む。resetKeys が変わると
  // エラー状態を解除して再試行する。
  if (!mount) return fallback;
  return (
    <ErrorBoundary
      label="footnote preview content"
      resetKeys={[mount, info]}
      fallback={fallback}
    >
      <MountedFootnoteContent
        mount={mount}
        info={info}
        sourceLink={sourceLink}
        fallback={fallback}
      />
    </ErrorBoundary>
  );
}

// 【補足】脚注のタイトルを出典リンクとして描画する。
//   - linkComponent がある場合: Markdown と同じリンク描画（安全性チェック等を含む）に委譲。
//     コンポーネント（関数）なら元の hast ノード（linkNode）も渡す。
//   - navigable なら通常の <a>（デスクトップ版では useExternalLinkOpener で外部ブラウザを開く）。
//   - それ以外はリンクにしない（div）。
function FootnoteSourceLink({
  note,
  title,
  navigable,
  linkComponent,
}: {
  note: FootnotePreview;
  title: string;
  navigable: boolean;
  linkComponent?: Components['a'];
}) {
  const openExternalLink = useExternalLinkOpener();
  const className =
    'line-clamp-2 font-semibold break-words text-popover-foreground hover:underline';
  if (note.href && linkComponent) {
    return createElement(
      linkComponent,
      {
        className,
        href: note.href,
        title: note.source,
        target: '_blank',
        rel: 'noopener noreferrer',
        ...(typeof linkComponent === 'string' ? {} : { node: note.linkNode }),
      },
      title,
    );
  }
  return navigable ? (
    <a
      className={className}
      href={note.href}
      title={note.source}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => openExternalLink(event, note.href)}
    >
      {title}
    </a>
  ) : (
    <div className="line-clamp-2 font-semibold break-words">{title}</div>
  );
}

// 【補足】既定のカード内容。画像の読み込みに失敗したら failedImage に記録してその画像を非表示にする
// （img の key に URL を使い、画像が変わったら要素を作り直す）。要約は長い場合スクロール可能で、
// tabIndex={0} によりキーボードでフォーカスしてスクロールできるようにしている。
function DefaultFootnoteContent({
  note,
  sourceLabel,
  sourceLink,
}: {
  note: FootnotePreview;
  sourceLabel: string;
  sourceLink: ReactNode;
}) {
  const [failedImage, setFailedImage] = useState<string>();
  return (
    <>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span
          aria-hidden="true"
          className="size-4 shrink-0 bg-current"
          style={{
            maskImage: cssUrlValue(knowledgeIcon),
            maskSize: 'contain',
            maskRepeat: 'no-repeat',
          }}
        />
        <span className="truncate">{sourceLabel}</span>
      </div>
      <div
        className="flex items-start gap-3"
        aria-live="polite"
        aria-atomic="true"
      >
        <div className="min-w-0 flex-1">
          {sourceLink}
          {note.summary && (
            <p
              data-web-shell-footnote-summary=""
              tabIndex={0}
              className="mt-1 max-h-48 overflow-y-auto overscroll-contain text-sm break-words text-muted-foreground"
            >
              {note.summary}
            </p>
          )}
        </div>
        {note.image && note.image !== failedImage && (
          <img
            key={note.image}
            src={note.image}
            alt=""
            className="size-16 shrink-0 rounded-lg object-cover"
            onError={() => setFailedImage(note.image)}
          />
        )}
      </div>
    </>
  );
}

// 【補足】ホストの mount 関数で独自描画するためのコンポーネント（React 外の命令的な DOM 操作との橋渡し）。
// ライフサイクル:
//   1. 初回: 空の <div>（container）と出典リンク差し込み先の <span>（pendingLink）を用意し、
//      mount(container, info) を呼ぶ。戻り値 handle は { update, dispose } を持つ必要がある。
//   2. handle が null/undefined: ホストがこの脚注の描画を「辞退」したとみなし、container を隠して
//      既定表示（fallback）を出す。辞退した脚注 ID は declined に記録し、再度は mount しない。
//   3. 以降 info が変わったら handle.update() を呼んで内容を更新する（再マウントはしない）。
//   4. mount 関数自体が変わった・辞退済みの脚注に切り替わった・アンマウント時は dispose で後片付けする。
//   5. 例外発生時は後片付けしてから再 throw し、外側の ErrorBoundary に既定表示へ切り替えさせる。
// 出典リンクは createPortal で pendingLink の中に React 要素として描画する（ホストは配置だけを決め、
// 中身は Web Shell が管理する）。
function MountedFootnoteContent({
  mount,
  info,
  sourceLink,
  fallback,
}: {
  mount: WebShellFootnotePreviewMount;
  info: PreviewData;
  sourceLink: ReactNode;
  fallback: ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const active = useRef<
    | {
        mount: WebShellFootnotePreviewMount;
        handle: WebShellFootnotePreviewHandle;
        container: HTMLElement;
        link: HTMLElement;
      }
    | undefined
  >(undefined);
  // 【補足】active: 現在マウント中のホスト描画（どの mount で作ったか・handle・コンテナ・リンク要素）。
  // declined: mount 関数ごとに「辞退された脚注 ID」の集合。mount が変わったらリセットする。
  // linkRoot: undefined=未確定、null=辞退（既定表示）、HTMLElement=Portal の差し込み先。
  const declined = useRef({ mount, ids: new Set<string>() });
  const [linkRoot, setLinkRoot] = useState<HTMLElement | null>();
  // 【補足】ホスト描画の後片付け。dispose が例外を投げてもログだけ出し、finally で必ず
  // リンク要素の除去とコンテナの中身の消去を行う（中途半端な DOM を残さないため）。
  const dispose = useCallback(() => {
    const previous = active.current;
    active.current = undefined;
    if (!previous) return;
    try {
      previous.handle.dispose();
    } catch (error) {
      console.error('[web-shell] footnote preview cleanup failed:', error);
    } finally {
      previous.link.remove();
      previous.container.replaceChildren();
    }
  }, []);

  // 【補足】useLayoutEffect は DOM 更新直後・ブラウザの描画前に同期実行される effect。
  // ホストの DOM 書き込みを描画前に済ませ、ちらつきを防ぐために useEffect ではなくこちらを使う。
  // `container.current!` の `!` は「null ではない」と型チェッカーに断言する非 null アサーション。
  useLayoutEffect(() => {
    const target = container.current!;
    let pendingLink: HTMLElement | undefined;
    try {
      if (declined.current.mount !== mount)
        declined.current = { mount, ids: new Set() };
      if (active.current?.mount !== mount) dispose();
      if (declined.current.ids.has(info.footnote.id)) dispose();
      const existing = active.current;
      if (existing) {
        existing.handle.update({ ...info, sourceLink: existing.link });
        return;
      }
      // A declined page hides this container; each host mount needs layout.
      // 辞退されたページではこのコンテナを隠しているが、ホストが mount するときは毎回
      // レイアウト（サイズ計算）が必要なので、表示状態に戻してから mount する。
      target.hidden = false;
      pendingLink = target.ownerDocument.createElement('span');
      pendingLink.dataset['webShellFootnoteSourceLink'] = '';
      const handle = mount(target, { ...info, sourceLink: pendingLink });
      if (handle == null) {
        declined.current.ids.add(info.footnote.id);
        pendingLink.remove();
        target.replaceChildren();
        target.hidden = true;
        setLinkRoot(null);
        return;
      }
      if (
        typeof handle.update !== 'function' ||
        typeof handle.dispose !== 'function'
      ) {
        if (typeof handle.dispose === 'function') handle.dispose();
        throw new Error(
          'Footnote preview mount must return update and dispose methods',
        );
      }
      declined.current.ids.delete(info.footnote.id);
      active.current = { mount, handle, container: target, link: pendingLink };
      setLinkRoot(pendingLink);
    } catch (error) {
      dispose();
      pendingLink?.remove();
      target.replaceChildren();
      throw error;
    }
  }, [mount, info, dispose]);
  // 【補足】アンマウント時のクリーンアップとして dispose を登録する（dispose 自体を返している）。
  useLayoutEffect(() => dispose, [dispose]);

  // 【補足】辞退時（linkRoot === null）は既定表示を出してコンテナを隠す。マウント成功時は
  // ホストのコンテナを表示し、出典リンクを Portal で差し込む。
  return (
    <>
      {linkRoot === null && fallback}
      <div
        ref={container}
        hidden={linkRoot === null}
        tabIndex={0}
        data-web-shell-footnote-custom-content=""
        className="max-h-[min(50vh,320px)] overflow-y-auto overscroll-contain"
        aria-live="polite"
        aria-atomic="true"
      />
      {linkRoot && createPortal(sourceLink, linkRoot)}
    </>
  );
}
