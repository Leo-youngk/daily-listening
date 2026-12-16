// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach,beforeEach,expect,it,vi } from 'vitest'
import { db } from '../src/lib/db'
import { importYoutubeEpisode,refreshYoutubeEpisodeCaptions } from '../src/lib/podcasts'
const video={videoId:'-d1dvrj_fMk',title:'Test',author:'Jay Shetty Podcast',duration:3262,cover:'',sourceUrl:'https://www.youtube.com/watch?v=-d1dvrj_fMk',audioUrl:'',sentences:[],hasCaptions:false}
beforeEach(()=>vi.stubGlobal('window',{dispatchEvent:vi.fn()}))
afterEach(async()=>{vi.unstubAllGlobals();await db.customEpisodes.clear()})
it('refreshes an existing YouTube import without requiring an audio URL or audio ASR',async()=>{
 await importYoutubeEpisode(video)
 const fetchMock=vi.fn(async(_url: string)=>Response.json({...video,sentences:[{i:0,start:0,end:3,en:'Hello.',zh:''}],hasCaptions:true}))
 vi.stubGlobal('fetch',fetchMock)
 const result=await refreshYoutubeEpisodeCaptions('yt_-d1dvrj_fMk')
 expect(result.sentences[0].en).toBe('Hello.')
 expect(result.audioUrl).toBe('')
 expect(fetchMock).toHaveBeenCalledTimes(1)
 expect(fetchMock.mock.calls[0][0]).toContain('/api/youtube/import?url=')
 expect(await db.customEpisodes.count()).toBe(1)
})
it('keeps already translated rows when reimporting the same native English captions',async()=>{
 const sentence={i:0,start:0,end:3,en:'Hello.',zh:'你好。'}
 await importYoutubeEpisode({...video,sentences:[sentence]})
 const result=await importYoutubeEpisode({...video,sentences:[{...sentence,zh:''}]})
 expect(result.sentences[0].zh).toBe('你好。')
})

it('opens a partial transcript, keeps better cues when retry returns less, and replaces it with complete captions', async () => {
  const opening = { i: 0, start: 0, end: 3, en: 'Hello.', zh: '你好。' }
  const second = { i: 1, start: 3, end: 7, en: 'Welcome to the show.', zh: '' }
  const ending = { i: 2, start: 3255, end: 3262, en: 'Goodbye.', zh: '' }
  const record = await importYoutubeEpisode(video)
  const payload = { ...video, hasCaptions: true, captionSource: 'panel', transcriptPartial: true, sentences: [opening, second] }
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(payload)))
  expect((await refreshYoutubeEpisodeCaptions(record.slug)).transcriptPartial).toBe(true)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...payload, sentences: [opening] })))
  expect((await refreshYoutubeEpisodeCaptions(record.slug)).sentences).toHaveLength(2)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...payload, transcriptPartial: false, sentences: [{ ...opening, zh: '' }, second, ending] })))
  const complete = await refreshYoutubeEpisodeCaptions(record.slug)
  expect(complete.transcriptPartial).toBe(false)
  expect(complete.sentences[0].zh).toBe('你好。')
  expect(complete.sentences.at(-1)?.en).toBe('Goodbye.')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(payload)))
  expect((await refreshYoutubeEpisodeCaptions(record.slug)).sentences).toHaveLength(3)
  expect((await importYoutubeEpisode({ ...video, sentences: payload.sentences, transcriptPartial: true })).sentences).toHaveLength(3)
  expect((await importYoutubeEpisode(video)).transcriptPartial).toBe(false)
})
