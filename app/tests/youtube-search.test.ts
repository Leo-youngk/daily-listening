// @vitest-environment node
import { expect,it } from 'vitest'
import { extractYoutubePageJson,parseYoutubeSearch } from '../functions/_lib/youtube-search'
it('extracts JSON with braces and escaped quotes inside video titles',()=>{
 const data={contents:{videoRenderer:{videoId:'-d1dvrj_fMk',title:{runs:[{text:'A {video} "title"'}]},lengthText:{simpleText:'54:23'},ownerText:{runs:[{text:'Jay Shetty Podcast'}]}}}}
 const html=`<script>var ytInitialData = ${JSON.stringify(data)};</script>`
 const result=parseYoutubeSearch(extractYoutubePageJson(html,'ytInitialData'))
 expect(result).toEqual([{videoId:'-d1dvrj_fMk',title:'A {video} "title"',author:'Jay Shetty Podcast',duration:3263,cover:'https://i.ytimg.com/vi/-d1dvrj_fMk/hqdefault.jpg',url:'https://www.youtube.com/watch?v=-d1dvrj_fMk'}])
})
it('deduplicates search results and excludes sponsored, live and non-video cards',()=>{
 const video={videoId:'-d1dvrj_fMk',title:{simpleText:'Test'},lengthText:{simpleText:'12:34'}}
 const parsed=parseYoutubeSearch({contents:[{adSlotRenderer:{videoRenderer:{...video,videoId:'AAAAAAAAAAA'}}},{videoRenderer:video},{videoRenderer:video},{videoRenderer:{...video,videoId:'BBBBBBBBBBB',lengthText:null}},{channelRenderer:{title:'A channel'}}]})
 expect(parsed.map(row=>row.videoId)).toEqual(['-d1dvrj_fMk'])
})
