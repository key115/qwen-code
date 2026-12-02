// 【補足】このファイルの役割: フォーム入力欄のレイアウト部品群（shadcn/ui ベース）。ラベル・入力部品・説明文・
// エラー表示をまとめて配置し、向き（縦/横/レスポンシブ）や無効・エラー状態のスタイルを一括で制御する。
// 構成: FieldSet（fieldset）/ FieldLegend / FieldGroup（複数フィールドのまとまり、コンテナクエリの基準）/
// Field（1 項目、role="group"）/ FieldContent / FieldLabel（label.tsx を利用）/ FieldTitle / FieldDescription /
// FieldSeparator（separator.tsx を利用）/ FieldError（エラー表示）。
// 子要素側（checkbox.tsx など）は group-data-[disabled=true]/field のように親の Field の状態を参照してスタイルを変える。
import { useMemo } from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';
import { Label } from './label';
import { Separator } from './separator';

function FieldSet({ className, ...props }: React.ComponentProps<'fieldset'>) {
  return (
    <fieldset
      data-slot="field-set"
      className={cn(
        'flex flex-col gap-4 has-[>[data-slot=checkbox-group]]:gap-3 has-[>[data-slot=radio-group]]:gap-3',
        className,
      )}
      {...props}
    />
  );
}

// 【補足】fieldset の見出し。variant='legend'（大きめ見出し）/ 'label'（ラベル相当の小さめ文字）。
function FieldLegend({
  className,
  variant = 'legend',
  ...props
}: React.ComponentProps<'legend'> & { variant?: 'legend' | 'label' }) {
  return (
    <legend
      data-slot="field-legend"
      data-variant={variant}
      className={cn(
        'mb-1.5 font-medium data-[variant=label]:text-sm data-[variant=legend]:text-base',
        className,
      )}
      {...props}
    />
  );
}

// 【補足】@container/field-group で CSS コンテナクエリの基準要素にする。
// 子の Field（orientation='responsive'）は画面幅ではなくこのグループの幅（@md/field-group）で縦横を切り替える。
function FieldGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="field-group"
      className={cn(
        'group/field-group @container/field-group flex w-full flex-col gap-5 data-[slot=checkbox-group]:gap-3 *:data-[slot=field-group]:gap-4',
        className,
      )}
      {...props}
    />
  );
}

// 【補足】Field の向きのバリアント:
// - vertical: ラベル → 入力を縦に並べる（既定）。
// - horizontal: 横並び（チェックボックス + ラベル等）。FieldContent があるときは上揃えにし、
//   チェックボックス/ラジオを 1px 下げてテキストの 1 行目と揃える。
// - responsive: FieldGroup の幅が md 以上なら横並び、未満なら縦並び。
// data-[invalid=true] のとき文字色を destructive（赤）にする（利用側が data-invalid を付ける）。
const fieldVariants = cva(
  'group/field flex w-full gap-2 data-[invalid=true]:text-destructive',
  {
    variants: {
      orientation: {
        vertical: 'flex-col *:w-full [&>.sr-only]:w-auto',
        horizontal:
          'flex-row items-center has-[>[data-slot=field-content]]:items-start *:data-[slot=field-label]:flex-auto has-[>[data-slot=field-content]]:[&>[role=checkbox],[role=radio]]:mt-px',
        responsive:
          'flex-col *:w-full @md/field-group:flex-row @md/field-group:items-center @md/field-group:*:w-auto @md/field-group:has-[>[data-slot=field-content]]:items-start @md/field-group:*:data-[slot=field-label]:flex-auto [&>.sr-only]:w-auto @md/field-group:has-[>[data-slot=field-content]]:[&>[role=checkbox],[role=radio]]:mt-px',
      },
    },
    defaultVariants: {
      orientation: 'vertical',
    },
  },
);

function Field({
  className,
  orientation = 'vertical',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof fieldVariants>) {
  return (
    <div
      role="group"
      data-slot="field"
      data-orientation={orientation}
      className={cn(fieldVariants({ orientation }), className)}
      {...props}
    />
  );
}

function FieldContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="field-content"
      className={cn(
        'group/field-content flex flex-1 flex-col gap-0.5 leading-snug',
        className,
      )}
      {...props}
    />
  );
}

// 【補足】ラベル。子に Field を含む場合（選択肢カード型の UI）は枠線付きのカード表示になり、
// 中のチェックボックス等がチェック済み（has-data-checked）ならカード全体を強調表示する。
function FieldLabel({
  className,
  ...props
}: React.ComponentProps<typeof Label>) {
  return (
    <Label
      data-slot="field-label"
      className={cn(
        'group/field-label peer/field-label flex w-fit gap-2 leading-snug group-data-[disabled=true]/field:opacity-50 has-data-checked:border-primary/30 has-data-checked:bg-primary/5 has-[>[data-slot=field]]:rounded-lg has-[>[data-slot=field]]:border *:data-[slot=field]:p-2.5 dark:has-data-checked:border-primary/20 dark:has-data-checked:bg-primary/10',
        'has-[>[data-slot=field]]:w-full has-[>[data-slot=field]]:flex-col',
        className,
      )}
      {...props}
    />
  );
}

// 【補足】label 要素を使わない見出し（入力部品と関連付けない純粋なタイトル）。data-slot は field-label を共有し、
// Field の horizontal レイアウトで同じ扱いを受ける。
function FieldTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="field-label"
      className={cn(
        'flex w-fit items-center gap-2 text-sm font-medium group-data-[disabled=true]/field:opacity-50',
        className,
      )}
      {...props}
    />
  );
}

function FieldDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <p
      data-slot="field-description"
      className={cn(
        'text-left text-sm leading-normal font-normal text-muted-foreground group-data-[orientation=horizontal]/field:text-balance [[data-variant=legend]+&]:-mt-1.5',
        'last:mt-0 nth-last-2:-mt-1',
        '[&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-primary',
        className,
      )}
      {...props}
    />
  );
}

// 【補足】区切り線。children があれば線の中央に文字（例: 「または」）を背景色付きで重ねて表示する。
// `!!children` は値を真偽値に変換する慣用句（data-content 属性に true/false を出す）。
function FieldSeparator({
  children,
  className,
  ...props
}: React.ComponentProps<'div'> & {
  children?: React.ReactNode;
}) {
  return (
    <div
      data-slot="field-separator"
      data-content={!!children}
      className={cn(
        'relative -my-2 h-5 text-sm group-data-[variant=outline]/field-group:-mb-2',
        className,
      )}
      {...props}
    >
      <Separator className="absolute inset-0 top-1/2" />
      {children && (
        <span
          className="relative mx-auto block w-fit bg-background px-2 text-muted-foreground"
          data-slot="field-separator-content"
        >
          {children}
        </span>
      )}
    </div>
  );
}

// 【補足】エラーメッセージ表示。children があればそれを優先、無ければ errors 配列（フォームライブラリの
// バリデーション結果を想定した { message?: string } の配列）から表示内容を作る:
// 1. errors が空なら何も表示しない（null を返す）。
// 2. message をキーにした Map で重複メッセージを除去する（Map は挿入順を保つ）。
// 3. 1 件ならテキストのみ、複数なら箇条書き（ul/li）で表示する。
// useMemo で children / errors が変わったときだけ再計算する。role="alert" で支援技術に即時通知される。
function FieldError({
  className,
  children,
  errors,
  ...props
}: React.ComponentProps<'div'> & {
  errors?: Array<{ message?: string } | undefined>;
}) {
  const content = useMemo(() => {
    if (children) {
      return children;
    }

    if (!errors?.length) {
      return null;
    }

    const uniqueErrors = [
      ...new Map(errors.map((error) => [error?.message, error])).values(),
    ];

    if (uniqueErrors?.length == 1) {
      return uniqueErrors[0]?.message;
    }

    return (
      <ul className="ml-4 flex list-disc flex-col gap-1">
        {uniqueErrors.map(
          (error, index) =>
            error?.message && <li key={index}>{error.message}</li>,
        )}
      </ul>
    );
  }, [children, errors]);

  if (!content) {
    return null;
  }

  return (
    <div
      role="alert"
      data-slot="field-error"
      className={cn('text-sm font-normal text-destructive', className)}
      {...props}
    >
      {content}
    </div>
  );
}

export {
  Field,
  FieldLabel,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLegend,
  FieldSeparator,
  FieldSet,
  FieldContent,
  FieldTitle,
};
