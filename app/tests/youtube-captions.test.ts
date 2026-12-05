// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { buildYoutubeEpisode, extractYoutubeVideoId } from '../functions/_lib/youtube'

const track = { languageCode: 'en', kind: 'asr', baseUrl: 'https://www.youtube.com/api/timedtext?v=-d1dvrj_fMk&lang=en' }
afterEach(() => {vi.unstubAllGlobals();vi.restoreAllMocks()})

it('accepts the reported URL including its leading dash and share parameter', () => {
 expect(extractYoutubeVideoId('https://youtu.be/-d1dvrj_fMk?si=eI54QDgZMzvx4YWJ')).toBe('-d1dvrj_fMk')
})

it('keeps the full 54-minute caption timeline instead of treating metadata as captions', async () => {
 vi.stubGlobal('fetch', vi.fn(async (url: string) => {
  const zh = new URL(url).searchParams.has('tlang')
  return Response.json({events:[{tStartMs:0,dDurationMs:3000,segs:[{utf8:zh?'你好。':'Hello.'}]},{tStartMs:3258000,dDurationMs:3000,segs:[{utf8:zh?'下次见。':'See you next time.'}]}]})
 }))
 const result=await buildYoutubeEpisode('-d1dvrj_fMk',{videoDetails:{title:'Test',lengthSeconds:'3262'},captions:{playerCaptionsTracklistRenderer:{captionTracks:[track]}}})
 expect(result.hasCaptions).toBe(true)
 expect(result.sentences[1]).toMatchObject({start:3258,end:3261,en:'See you next time.',zh:'下次见。'})
})

it('does not claim captions exist when YouTube returns empty timedtext', async () => {
 vi.stubGlobal('fetch',vi.fn(async()=>new Response('')))
 const result=await buildYoutubeEpisode('-d1dvrj_fMk',{videoDetails:{title:'Test',lengthSeconds:'3262'},captions:{playerCaptionsTracklistRenderer:{captionTracks:[track]}}})
 expect(result.hasCaptions).toBe(false)
 expect(result.sentences).toEqual([])
})

it('reads native transcript times without duplicating accessibility labels or footer text',async()=>{
 const {parseYoutubeTranscriptDom}=await import('../functions/_lib/youtube')
 const result=parseYoutubeTranscriptDom('Search transcript\nChapter 1: Intro\n0:00\n0 seconds\nHello.\n0:09\n9 seconds\nWe continue.\n54:13\n54 minutes, 13 seconds\nSee you.\nEnglish (auto-generated)\nSubscribe',3262)
 expect(result.map(s=>s.en)).toEqual(['Hello.','We continue.','See you.'])
 expect(result[2]).toMatchObject({start:3253,end:3262})
})
