import { useEffect, useState } from 'react'
import { CheckIcon } from 'lucide-react'
import { DEFAULT_AI_MODEL, DEFAULT_OFFICIAL_MODELS } from '../../shared/ai-profile'
import type { AiProfile, AiProfileStatus } from '../../shared/ai-profile'
import { aiRequestHeaders, loadAiProfile, saveAiProfile } from '../lib/ai-settings'

export default function AiModelSettings() {
  const [profile, setProfile] = useState(loadAiProfile)
  const [status, setStatus] = useState<AiProfileStatus | null>(null)
  const [showMore, setShowMore] = useState(() => profile.startsWith('ling:') && profile !== 'ling:Ling-3.2-flash')
  const [model, setModel] = useState(() => profile.startsWith('ling:') ? profile.slice(5) : '')
  const [message, setMessage] = useState('')
  const [testing, setTesting] = useState(false)

  useEffect(() => {
    const stop = new AbortController()
    void fetch('/api/ai/profiles', { signal: stop.signal })
      .then(async response => {
        if (!response.ok) return
        const data = await response.json() as AiProfileStatus
        if (Array.isArray(data?.models) && !stop.signal.aborted) setStatus(data)
      }).catch(() => {})
    return () => stop.abort()
  }, [])

  const select = (next: AiProfile) => {
    if (!saveAiProfile(next)) {
      setMessage('设置未能保存，请检查本机存储。')
      return
    }
    setProfile(next)
    setMessage('已保存。之后的新请求使用此设置。')
  }

  const test = async () => {
    setTesting(true)
    setMessage('正在请求模型…')
    try {
      const response = await fetch('/api/ai/translate-podcast', {
        method: 'POST', headers: aiRequestHeaders(profile), signal: AbortSignal.timeout(35_000),
        body: JSON.stringify({
          sentences: [{ i: 0, start: 0, end: 2, en: 'A little practice every day helps.' }],
          cacheable: false, stream: true,
        }),
      })
      if (!response.ok) {
        const problem = await response.json().catch(() => null) as { error?: string } | null
        throw new Error(problem?.error || `连接失败（HTTP ${response.status}）`)
      }
      // Request the actual subtitle route, no hardcoded success or use of a cached sample.
      // The bounded single line covers providers that stream or return a whole batch.
      let translated = ''
      let requestedModel = ''
      let reportedModel = ''
      let failure = ''
      if (response.headers.get('content-type')?.includes('text/event-stream')) {
        for (const event of (await response.text()).split('\n')) {
          if (!event.startsWith('data:')) continue
          const data = JSON.parse(event.slice(5)) as { zh?: string; model?: string; providerReportedModel?: string; message?: string }
          if (typeof data.zh === 'string') { translated = data.zh; requestedModel = data.model ?? '' }
          if (typeof data.providerReportedModel === 'string') reportedModel = data.providerReportedModel
          if (typeof data.message === 'string') failure = data.message
        }
      } else {
        const data = await response.json() as { sentences?: Array<{ zh?: string }>; translationProvider?: string }
        translated = data.sentences?.[0]?.zh ?? ''
        requestedModel = data.translationProvider ?? ''
      }
      const modelLabel = reportedModel ? `（${reportedModel}）` : requestedModel ? `（已请求 ${requestedModel}）` : ''
      setMessage(/[\p{Script=Han}]/u.test(translated)
        ? `连接成功${modelLabel}：${translated}`
        : failure || '模型没有返回有效的中文。')
    } catch (error) {
      setMessage(error instanceof Error && error.name === 'Error' ? error.message : '连接超时或网络不可用。')
    } finally {
      setTesting(false)
    }
  }

  const models: readonly string[] = status?.models ?? DEFAULT_OFFICIAL_MODELS
  const defaultDetail = status?.officialAvailable === false
    ? `官方密钥未配置，当前使用原有配置（${status.legacyTranslationModel}）`
    : '使用百灵官方接口；未配置官方密钥时保留原有配置。'
  const choices: { value: AiProfile; title: string; detail: string }[] = [
    { value: 'default', title: `默认 · ${DEFAULT_AI_MODEL}`, detail: defaultDetail },
    { value: 'legacy', title: '原有配置', detail: status ? `字幕：${status.legacyTranslationModel}；保留原有讲解和提词服务。` : '保留原来的服务和模型。' },
    { value: 'ling:Ling-3.2-flash', title: 'Ling 3.2 Flash', detail: '始终使用官方 Flash，不自动改用其他模型。' },
  ]

  return (
    <>
      <div className="group" role="group" aria-label="模型配置">
        {choices.map(choice => (
          <button
            key={choice.value}
            className="group-row me-choice"
            type="button"
            aria-pressed={profile === choice.value}
            onClick={() => select(choice.value)}
            disabled={testing}
          >
            <span className="min-w-0 flex-1">
              <span className="group-row-label block">{choice.title}</span>
              <span className="group-row-sub block whitespace-normal">{choice.detail}</span>
            </span>
            {profile === choice.value && <CheckIcon className="me-choice-check" aria-hidden />}
          </button>
        ))}
        <button className="group-row me-choice" type="button" aria-expanded={showMore} onClick={() => setShowMore(v => !v)}>
          <span className="group-row-label">选择其他百灵型号</span>
          {!choices.some(choice => choice.value === profile) && <CheckIcon className="me-choice-check" aria-hidden />}
        </button>
        {showMore && (
          <form className="flex min-w-0 flex-col gap-3 p-4" onSubmit={event => {
            event.preventDefault()
            const clean = model.trim()
            if (!models.includes(clean)) {
              setMessage('请输入下方列出的已启用型号，注意大小写。')
              return
            }
            select(`ling:${clean}`)
          }}>
            <label className="group-row-sub" htmlFor="ai-model-id">官方模型 ID</label>
            <input
              className="min-w-0 rounded-xl border border-border bg-background px-3 py-2 text-base"
              id="ai-model-id" placeholder="例如 Ling-3.1-flash" value={model} maxLength={120}
              onChange={event => setModel(event.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false}
            />
            <div className="flex flex-wrap gap-2">
              {models.map(id => <button className="row-button" type="button" key={id} onClick={() => setModel(id)}>{id}</button>)}
            </div>
            <button className="row-button self-end" type="submit" disabled={testing}>保存模型</button>
          </form>
        )}
      </div>
      <p className="me-sub-foot">影响新生成的字幕翻译、句子讲解和词汇分析。已保存的字幕、笔记和学习记录不变。英文音频识别不受影响。</p>
      <div className="group">
        <button className="group-row me-choice" type="button" onClick={() => void test()} disabled={testing}>
          <span className="group-row-label">{testing ? '测试中…' : '测试连接'}</span>
        </button>
      </div>
      {message && <p className="me-sub-foot" role="status">{message}</p>}
    </>
  )
}
