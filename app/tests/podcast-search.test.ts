import { afterEach, describe, expect, it, vi } from 'vitest'
import { searchPodcasts } from '../src/lib/podcasts'
import { readPodcastDirectory } from '../src/lib/podcast-directory'

const result = {
  collectionId: 1, collectionName: 'BBC Learning English', artistName: 'BBC',
  feedUrl: 'https://feeds.bbci.co.uk/p02pc9tn.rss', trackCount: 100,
}
afterEach(() => vi.unstubAllGlobals())

describe('podcast discovery', () => {
  it('uses the browser connection when the server directory is rate limited', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: 'HTTP 429' }, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ results: [result] }))
    vi.stubGlobal('fetch', fetchMock)
    const items = await searchPodcasts('BBC fallback')
    expect(items[0]).toMatchObject({ title: result.collectionName, feedUrl: result.feedUrl })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const url = new URL(fetchMock.mock.calls[1][0])
    expect(url.hostname).toBe('itunes.apple.com')
    expect(url.searchParams.get('country')).toBe('US')
    expect(url.searchParams.get('term')).toBe('BBC fallback')
    await searchPodcasts('BBC fallback')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('cancels a superseded search without starting a fallback request', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn().mockImplementationOnce(async () => {
      controller.abort()
      throw new DOMException('Aborted', 'AbortError')
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(searchPodcasts('cancelled query', controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('reports an unavailable directory and permits a later retry', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(Response.json({ results: [{ id: '1', title: 'Recovered' }] }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(searchPodcasts('retry after outage')).rejects.toThrow('暂时无法连接播客目录')
    expect(await searchPodcasts('retry after outage')).toMatchObject([{ title: 'Recovered' }])
  })

  it('only returns shows with a usable feed or source and deduplicates them', () => {
    expect(readPodcastDirectory({ results: [result, result, { collectionId: 2, collectionName: 'Missing URL' }] })).toHaveLength(1)
  })
})
