import type { ReactNode } from 'react'

/**
 * Apple Books / iOS 18 风格圆形进度环小组件（Activity / Reading Goal Ring）
 */
export function IosActivityRing({
  progress,
  size = 52,
  strokeWidth = 5.5,
  centerText,
  accent,
}: {
  /** 0..1 */
  progress: number
  size?: number
  strokeWidth?: number
  centerText?: string
  accent?: string
}) {
  const clamped = Math.max(0, Math.min(1, progress))
  const r = (size - strokeWidth) / 2
  const circumference = 2 * Math.PI * r
  const offset = circumference * (1 - clamped)

  return (
    <div className="ios-ring" style={{ width: size, height: size }}>
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} aria-hidden>
        <circle
          className="ios-ring-track"
          cx={size / 2}
          cy={size / 2}
          r={r}
          strokeWidth={strokeWidth}
        />
        <circle
          className="ios-ring-value"
          cx={size / 2}
          cy={size / 2}
          r={r}
          strokeWidth={strokeWidth}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          style={accent ? { stroke: accent } : undefined}
        />
      </svg>
      {centerText && <span className="ios-ring-center tabular-nums">{centerText}</span>}
    </div>
  )
}

/**
 * iOS 大标题顶栏（Large Navigation Title + 右侧单一高意图动作）
 */
export function IosLargeHeader({
  title,
  subtitle,
  action,
}: {
  title: string
  subtitle?: string
  action?: ReactNode
}) {
  return (
    <header className="ios-large-header">
      <div className="min-w-0 flex-1">
        <h2 className="ios-large-title">{title}</h2>
        {subtitle && <p className="ios-large-sub">{subtitle}</p>}
      </div>
      {action && <div className="ios-large-action">{action}</div>}
    </header>
  )
}

/**
 * iOS Bento 小组件容器（2 列网格，自动适配手机与桌面）
 */
export function IosWidgetGrid({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`ios-widget-grid ${className}`}>{children}</div>
}

/**
 * iOS 交互式小组件卡片（统一圆角 20px、柔和层级、按压缩放反馈）
 */
export function IosWidgetCard({
  onClick,
  ariaLabel,
  className = '',
  children,
}: {
  onClick?: () => void
  ariaLabel?: string
  className?: string
  children: ReactNode
}) {
  if (onClick) {
    return (
      <button type="button" onClick={onClick} aria-label={ariaLabel} className={`ios-widget-card is-interactive ${className}`}>
        {children}
      </button>
    )
  }
  return <div className={`ios-widget-card ${className}`}>{children}</div>
}
