// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { translatePodcastTranscript } from '../src/lib/ai'

afterEach(() => vi.unstubAllGlobals())

it('sends only missing captions and preserves existing Chinese, words and timestamps', async () => {
  const fetchMock = vi.fn().mockResolvedValue(Response.json({ sentences: [{ i: 7, zh: '补充翻译。', start: 999, end: 1000 }] }))
  vi.stubGlobal('fetch', fetchMock)
  const sentences = [
    { i: 6, start: 0, end: 3, en: 'Keep this.', zh: '保留这句。' },
    { i: 7, start: 3, end: 5, en: 'Translate this.', zh: '' },
  ]
  const keywords = [{ term: 'keep', def: '保留' }]
  const result = await translatePodcastTranscript({ title: 'Test', sentences, keywords, partialClip: true })
  expect(fetchMock.mock.calls[0][0]).toBe('/api/ai/translate-podcast')
  expect(JSON.parse(fetchMock.mock.calls[0][1].body).sentences).toEqual([{ i: 7, start: 3, end: 5, en: 'Translate this.' }])
  expect(result).toEqual({ sentences: [sentences[0], { ...sentences[1], zh: '补充翻译。' }], keywords, partialClip: true })
})

it('makes no network request when the transcript is already translated', async () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  const req = { title: 'Test', sentences: [{ i: 0, start: 0, end: 1, en: 'Hello.', zh: '你好。' }], keywords: [] }
  expect(await translatePodcastTranscript(req)).toBe(req)
  expect(fetchMock).not.toHaveBeenCalled()
})

it('bounds long episodes to 48 rows per request, three in flight, and reports saved progress', async () => {
  let active=0,peak=0
  const fetchMock=vi.fn(async(_url:string,init:RequestInit)=>{
    active++;peak=Math.max(peak,active)
    const rows=JSON.parse(String(init.body)).sentences as Array<{i:number;start:number;end:number;en:string}>
    expect(rows.length).toBeLessThanOrEqual(48)
    await new Promise(resolve=>setTimeout(resolve,0))
    active--
    return Response.json({sentences:rows.map(row=>({...row,zh:`翻译${row.i}`}))})
  })
  vi.stubGlobal('fetch',fetchMock)
  const sentences=Array.from({length:307},(_,i)=>({i,start:i,end:i+1,en:`A sentence ${i}.`,zh:''}))
  const saved:number[]=[]
  const result=await translatePodcastTranscript({title:'Long request bound check',sentences,keywords:[]},undefined,partial=>{saved.push(partial.sentences.filter(s=>s.zh).length)})
  expect(result.sentences).toHaveLength(307)
  expect(result.sentences[306]).toMatchObject({start:306,zh:'翻译306'})
  expect(peak).toBe(3)
  expect(fetchMock).toHaveBeenCalledTimes(7)
  expect(saved).toHaveLength(7)
  expect(saved.at(-1)).toBe(307)
  expect(saved.every((count,i)=>i===0 || count>saved[i-1])).toBe(true)
})

it('retains completed groups after a failed request and retries only the missing rows', async () => {
 let fail=true
 const fetchMock=vi.fn(async(_url:string,init:RequestInit)=>{
  const rows=JSON.parse(String(init.body)).sentences as Array<{i:number;start:number;end:number;en:string}>
  if(fail && rows[0].i===48) throw new Error('Temporary network failure')
  return Response.json({sentences:rows.map(row=>({...row,zh:`保留翻译${row.i}`}))})
 })
 vi.stubGlobal('fetch',fetchMock)
 const req={title:'Resume group check',sentences:Array.from({length:100},(_,i)=>({i,start:i,end:i+1,en:`Resume sentence ${i}.`,zh:''})),keywords:[]}
 let saved=req.sentences
 await expect(translatePodcastTranscript(req,undefined,partial=>{saved=partial.sentences})).rejects.toThrow('Temporary network failure')
 expect(saved.filter(row=>row.zh)).toHaveLength(52)
 fail=false
 const result=await translatePodcastTranscript({...req,sentences:saved})
 expect(result.sentences.every(row=>row.zh)).toBe(true)
 expect(fetchMock).toHaveBeenCalledTimes(5)
 expect(JSON.parse(fetchMock.mock.calls[4][1].body as string).sentences[0].i).toBe(48)
})

it('automatically retries one transient server failure without repeating successful groups', async () => {
 let failures=0
 const fetchMock=vi.fn(async(_url:string,init:RequestInit)=>{
  const rows=JSON.parse(String(init.body)).sentences as Array<{i:number;start:number;end:number;en:string}>
  if(rows[0].i===48 && failures++===0)return Response.json({error:'Temporary upstream failure'},{status:502})
  return Response.json({sentences:rows.map(row=>({...row,zh:`自动重试${row.i}`}))})
 })
 vi.stubGlobal('fetch',fetchMock)
 const sentences=Array.from({length:100},(_,i)=>({i,start:i,end:i+1,en:`Transient check ${i}.`,zh:''}))
 const result=await translatePodcastTranscript({title:'Automatic group retry',sentences,keywords:[]})
 expect(result.sentences.every(row=>row.zh)).toBe(true)
 expect(fetchMock).toHaveBeenCalledTimes(4)
 expect(fetchMock.mock.calls.filter(([,init])=>JSON.parse(String(init.body)).sentences[0].i===0)).toHaveLength(1)
})
