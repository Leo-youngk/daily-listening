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
