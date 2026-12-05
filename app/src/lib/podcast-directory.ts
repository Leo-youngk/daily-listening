export interface PodcastSearchResult {
  id: string
  title: string
  author: string
  artwork: string
  feedUrl: string
  genre: string
  episodeCount: number
  sourceUrl: string
}

interface ItunesResult {
  collectionId?: number
  collectionName?: string
  artistName?: string
  artworkUrl600?: string
  artworkUrl100?: string
  feedUrl?: string
  primaryGenreName?: string
  trackCount?: number
  collectionViewUrl?: string
}

export function podcastDirectoryUrl(query: string): string {
  const params = new URLSearchParams({
    term: query.trim().slice(0, 100),
    media: 'podcast',
    entity: 'podcast',
    country: /[\u3400-\u9fff]/.test(query) ? 'CN' : 'US',
    limit: '20',
  })
  return `https://itunes.apple.com/search?${params}`
}

export function readPodcastDirectory(data: unknown): PodcastSearchResult[] {
  const items = (data as { results?: unknown } | null)?.results
  if (!Array.isArray(items)) throw new Error('播客目录返回了无效结果，请重试')
  const seen = new Set<string>()
  const results: PodcastSearchResult[] = []
  for (const item of items as ItunesResult[]) {
    if (!item || typeof item.collectionName !== 'string') continue
    const feedUrl = typeof item.feedUrl === 'string' && /^https?:\/\//i.test(item.feedUrl) ? item.feedUrl : ''
    const sourceUrl = typeof item.collectionViewUrl === 'string' && /^https?:\/\//i.test(item.collectionViewUrl)
      ? item.collectionViewUrl
      : feedUrl
    if (!sourceUrl) continue
    const id = String(item.collectionId ?? (feedUrl || sourceUrl))
    if (seen.has(id)) continue
    seen.add(id)
    results.push({
      id,
      title: item.collectionName || 'Untitled Podcast',
      author: item.artistName ?? '',
      artwork: item.artworkUrl600 ?? item.artworkUrl100 ?? '',
      feedUrl,
      genre: item.primaryGenreName ?? '',
      episodeCount: item.trackCount ?? 0,
      sourceUrl,
    })
  }
  return results
}

export async function searchPodcastDirectory(query: string, signal?: AbortSignal, timeoutMs = 6000): Promise<PodcastSearchResult[]> {
  const response = await fetch(podcastDirectoryUrl(query), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
  })
  if (!response.ok) throw new Error(`播客目录暂时不可用（HTTP ${response.status}）`)
  return readPodcastDirectory(await response.json())
}
