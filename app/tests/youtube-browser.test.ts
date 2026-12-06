import fc from 'fast-check'
// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const state=vi.hoisted(()=>({limits:vi.fn(),launch:vi.fn()}))
vi.mock('@cloudflare/puppeteer',()=>({default:state}))
import { fetchBrowserYoutubeEpisode } from '../functions/_lib/youtube-browser'
const title='A full interview'
function makeBrowser(body:string){
 const page={setRequestInterception:vi.fn(),on:vi.fn(),goto:vi.fn(),waitForFunction:vi.fn(),evaluate:vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce(JSON.stringify({title,author:'A channel',duration:3262,body}))}
 const browser={newPage:vi.fn(async()=>page),close:vi.fn(async()=>{})}
 state.launch.mockResolvedValue(browser)
 return {browser,page}
}
beforeEach(()=>{state.limits.mockResolvedValue({allowedBrowserAcquisitions:1});state.launch.mockReset()})
afterEach(()=>vi.clearAllMocks())
it('removes page metadata from the last cue and always closes the browser',async()=>{
 const {browser,page}=makeBrowser('Search transcript\n0:00\n0 seconds\nHello.\n54:18\n54 minutes, 18 seconds\nOrder today.\nA full interview\nA channel\n6M subscribers')
 const result=await fetchBrowserYoutubeEpisode('-d1dvrj_fMk',{fetch})
 expect(page.goto.mock.calls[0][0]).toBe('https://www.youtube.com/watch?v=-d1dvrj_fMk&hl=en')
 expect(result.sentences.at(-1)).toMatchObject({start:3258,end:3262,en:'Order today.'})
 expect(browser.close).toHaveBeenCalledTimes(1)
})
it('rejects partial transcript panels rather than saving only the opening minutes',async()=>{
 const {browser}=makeBrowser('Search transcript\n0:00\n0 seconds\nHello.\n0:09\n9 seconds\nAnother sentence.')
 await expect(fetchBrowserYoutubeEpisode('-d1dvrj_fMk',{fetch})).rejects.toThrow('视频字幕尚未完整加载')
 expect(browser.close).toHaveBeenCalledTimes(1)
})
it('avoids creating a browser when the account is temporarily rate limited',async()=>{
 state.limits.mockResolvedValue({allowedBrowserAcquisitions:0})
 await expect(fetchBrowserYoutubeEpisode('-d1dvrj_fMk',{fetch})).rejects.toThrow('繁忙')
 expect(state.launch).not.toHaveBeenCalled()
})


it('P42 browser fallback always releases its browser for full, partial and failed transcript panels',async()=>{
 await fc.assert(fc.asyncProperty(fc.boolean(),fc.integer({min:1,max:50}),async(full,gap)=>{
  const seconds=full?3262-gap:gap
  const {browser}=makeBrowser(`Search transcript\n0:00\n0 seconds\nHello.\n${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}\n${seconds} seconds\nLast line.\nA full interview\nA channel`)
  if(full)expect((await fetchBrowserYoutubeEpisode('-d1dvrj_fMk',{fetch})).sentences.at(-1)?.en).toBe('Last line.')
  else await expect(fetchBrowserYoutubeEpisode('-d1dvrj_fMk',{fetch})).rejects.toThrow('视频字幕尚未完整加载')
  expect(browser.close).toHaveBeenCalledTimes(1)
 }),{numRuns:40})
})
