import { cn } from '@/lib/utils'

interface Props<T extends string> {
  value: T
  options: readonly (readonly [T, string])[]
  onChange: (value: T) => void
  label: string
  /** tabs：切换视图；choice：设置里的单选 */
  kind?: 'tabs' | 'choice'
  size?: 'md' | 'sm'
  className?: string
}

/** iOS 18 / Konsta UI 分段控件：系统灰轨道 + 弹性滑动白色指示块 */
export default function Segmented<T extends string>({
  value, options, onChange, label, kind = 'tabs', size = 'md', className,
}: Props<T>) {
  const tabs = kind === 'tabs'
  const activeIndex = Math.max(0, options.findIndex(([key]) => key === value))
  const count = Math.max(1, options.length)

  return (
    <div
      role={tabs ? 'tablist' : 'radiogroup'}
      aria-label={label}
      className={cn('segmented', size === 'sm' && 'is-small', className)}
    >
      <span
        className="segmented-thumb"
        aria-hidden
        style={{
          width: `calc((100% - 6px) / ${count})`,
          transform: `translateX(${activeIndex * 100}%)`,
        }}
      />
      {options.map(([key, text]) => (
        <button
          key={key}
          type="button"
          role={tabs ? 'tab' : 'radio'}
          aria-selected={tabs ? value === key : undefined}
          aria-checked={tabs ? undefined : value === key}
          onClick={() => onChange(key)}
        >
          {text}
        </button>
      ))}
    </div>
  )
}
