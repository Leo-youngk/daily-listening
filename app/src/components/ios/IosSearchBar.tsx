import { useRef, useState } from 'react'
import { SearchIcon, XIcon } from 'lucide-react'

interface Props {
  value: string
  onChange: (next: string) => void
  placeholder: string
  ariaLabel?: string
  onSubmit?: () => void
  /** 是否在聚焦/有内容时滑出 iOS 风格「取消」按钮（Konsta UI Searchbar 模式） */
  showCancel?: boolean
  className?: string
}

/**
 * iOS 18 / Konsta UI 风格搜索栏：
 * - 系统浅灰半透明填充（非白底硬框）
 * - 聚焦平滑提亮与柔和焦点环
 * - 圆形内置清空键 + 右侧弹性滑入「取消」按钮
 */
export default function IosSearchBar({
  value,
  onChange,
  placeholder,
  ariaLabel,
  onSubmit,
  showCancel = true,
  className = '',
}: Props) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [focused, setFocused] = useState(false)
  const cancelVisible = showCancel && (focused || value.length > 0)

  const handleClear = () => {
    onChange('')
    inputRef.current?.focus()
  }

  const handleCancel = () => {
    onChange('')
    setFocused(false)
    inputRef.current?.blur()
  }

  return (
    <div className={`ios-searchbar ${focused ? 'is-focused' : ''} ${cancelVisible ? 'has-cancel' : ''} ${className}`}>
      <label className="ios-searchbar-field">
        <SearchIcon className="ios-searchbar-icon" aria-hidden />
        <input
          ref={inputRef}
          type="search"
          value={value}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={e => onChange(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && onSubmit) {
              e.preventDefault()
              onSubmit()
            } else if (e.key === 'Escape') {
              handleCancel()
            }
          }}
          placeholder={placeholder}
          aria-label={ariaLabel ?? placeholder}
          enterKeyHint="search"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
        {value && (
          <button
            type="button"
            className="ios-searchbar-clear"
            onMouseDown={e => e.preventDefault()}
            onClick={handleClear}
            aria-label="清空"
          >
            <XIcon />
          </button>
        )}
      </label>
      {showCancel && (
        <button
          type="button"
          className="ios-searchbar-cancel"
          tabIndex={cancelVisible ? 0 : -1}
          aria-hidden={!cancelVisible}
          onMouseDown={e => e.preventDefault()}
          onClick={handleCancel}
        >
          取消
        </button>
      )}
    </div>
  )
}
