import type { CfPagesContext } from '../../_lib/cf-ai'
import { getEdgeCache, jsonResp, overEdgeRateLimit } from '../../_lib/cf-ai'
import { searchYoutubeVideos } from '../../_lib/youtube-search'
export const onRequestGet=async(context:CfPagesContext):Promise<Response>=>{
 const q=new URL(context.request.url).searchParams.get('q')?.trim().slice(0,160)??''
 if(!q)return jsonResp({results:[]})
 const cache=getEdgeCache(context.env)
 const key=new Request(`${new URL(context.request.url).origin}/__cf_youtube_search/v1/${encodeURIComponent(q.toLowerCase())}`)
 const hit=await cache?.match(key)
 if(hit)return hit
 if(await overEdgeRateLimit(context.request.headers.get('CF-Connecting-IP')??'unknown','youtube-search',30,60))return jsonResp({error:'搜索过于频繁，请稍后重试'},429)
 try{
  const response=jsonResp({results:await searchYoutubeVideos(q)},200,600)
  if(cache)context.waitUntil(cache.put(key,response.clone()))
  return response
 }catch{return jsonResp({error:'YouTube 搜索暂不可用，请稍后重试'},502)}
}
