"""Playwright controlled IFrame-protocol acceptance. No production API calls, media download, or external account access. Build dist first. Optional CHROMIUM_EXECUTABLE and DAILY_LISTENING_BROWSER_RESULTS environment variables."""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, unquote, parse_qs
import json,mimetypes,os,tempfile
BASE=Path(os.environ.get('DAILY_LISTENING_BROWSER_RESULTS') or tempfile.mkdtemp(prefix='daily-listening-youtube-qa-')).resolve()
BASE.mkdir(parents=True,exist_ok=True)
DIST=Path(__file__).resolve().parents[1]/'app/dist'
URL='http://daily-listening.audit.test'
sample={'videoId':'jNQXAC9IVRw','title':'Me at the zoo','author':'jawed','url':'https://www.youtube.com/watch?v=jNQXAC9IVRw','duration':19,'cover':''}
publisher={'id':'publisher-test','title':'Directory audio candidate','author':'Different publisher','feedUrl':'https://publisher.example/rss','sourceUrl':'','artwork':'','genre':'','episodeCount':1}
feed={'show':{**publisher,'description':''},'episodes':[{'id':'not-a-proven-match','title':sample['title'],'date':'2026-12-25','duration':41,'audioUrl':'https://publisher.example/episode.mp3','cover':'','description':''}]}
FAKE="""window.probes=[];window.YT={Player:class {constructor(el,opts){this.opts=opts;this.probe={videoId:opts.videoId,play:0,pause:0,time:0,ready:false,events:opts.events,playerVars:opts.playerVars,instance:this};window.probes.push(this.probe);const native=document.createElement('button');native.textContent='模拟原生播放键';native.style.cssText='color:white;position:absolute;inset:40% 20%;background:#333';native.onclick=()=>{this.playVideo();opts.events.onStateChange?.({data:1,target:this})};el.appendChild(native);this.probe.release=()=>{this.probe.ready=true;opts.events.onReady({target:this})};}setPlaybackRate(){}getDuration(){return 19}getCurrentTime(){return this.probe.time}seekTo(t){this.probe.time=t}pauseVideo(){this.probe.pause++;this.opts.events.onStateChange?.({data:2,target:this})}playVideo(){this.probe.play++}destroy(){this.probe.destroyed=true}}};window.onYouTubeIframeAPIReady?.();"""
def run(p,w,h):
  b=p.chromium.launch(executable_path=os.environ.get('CHROMIUM_EXECUTABLE') or None,headless=True,args=['--disable-dev-shm-usage'])
  ctx=b.new_context(viewport={'width':w,'height':h},is_mobile=True,has_touch=True,service_workers='block')
  page=ctx.new_page()
  page.set_default_timeout(10000)
  errors=[]
  feed_requests=[]
  directory_queries=[]
  page.on('pageerror',lambda e: errors.append(str(e)))
  def route(r):
    q=r.request; u=urlparse(q.url); path=unquote(u.path)
    if q.method not in ('GET','HEAD') or q.resource_type=='media':return r.abort()
    if q.url.startswith(URL):
      if path=='/api/youtube/search':return r.fulfill(json={'results':[sample]})
      if path=='/api/podcasts/search':
        directory_queries.append(parse_qs(u.query).get('q',[''])[0])
        return r.fulfill(json={'results':[publisher]})
      if path=='/api/podcasts/feed':
        feed_requests.append(parse_qs(u.query).get('url',[''])[0])
        return r.fulfill(json=feed)
      if path.startswith('/api/'):return r.fulfill(status=503,json={'error':'isolated audit: no upstream writes'})
      dest=(DIST/('index.html' if path=='/' else path[1:])).resolve()
      if DIST.resolve() in dest.parents and dest.is_file():return r.fulfill(content_type=mimetypes.guess_type(str(dest))[0] or 'application/octet-stream',body=dest.read_bytes())
      return r.fulfill(status=404,body='')
    if u.netloc=='www.youtube.com' and path=='/iframe_api':return r.fulfill(content_type='application/javascript',body=FAKE)
    if q.url.startswith('blob:') or q.url.startswith('data:'):return r.continue_()
    return r.abort()
  ctx.route('**/*',route)
  def complete_visible_start():
    if w>h:
      # The custom play controls may be below the fold. A programmatic request
      # must be refused until the real player is sufficiently visible. Native
      # playback is an explicit user gesture, not a suppressed autoplay retry.
      page.wait_for_timeout(300)
      if page.evaluate('probes.at(-1).play')==0:
        page.locator('.yt-playback-diagnostic').get_by_text('播放器当前未充分显示',exact=False).wait_for()
        page.get_by_role('button',name='模拟原生播放键').tap()
    page.wait_for_function('probes.at(-1).play===1')
  try:
    page.goto(URL,wait_until='domcontentloaded')
    page.get_by_role('button',name='搜索或导入播客和视频').tap()
    page.get_by_text('YouTube',exact=True).tap()
    box=page.get_by_placeholder('搜索视频、节目、嘉宾，也可粘贴链接');box.fill('me at the zoo');box.press('Enter')
    if h>w:
      page.get_by_role('button',name='查找播客音频 '+sample['title'],exact=True).tap()
      page.get_by_text('尚未确认是同一节目或同一音轨',exact=False).wait_for()
      page.get_by_text(publisher['title'],exact=True).tap()
      page.get_by_role('button',name='导入并听 '+sample['title'],exact=True).wait_for()
      assert '/talk/' not in page.url
      assert directory_queries==[sample['author']] and feed_requests==[publisher['feedUrl']]
      page.get_by_role('button',name='返回原视频结果').tap()
    page.get_by_role('button',name='导入 '+sample['title'],exact=True).tap()
    page.wait_for_function('Boolean(window.probes?.length)')
    toggle=page.locator('button.player-toggle').filter(visible=True).first
    assert toggle.is_enabled()
    toggle.tap()
    assert page.evaluate('probes.at(-1).play')==0
    page.evaluate('probes.at(-1).release()')
    complete_visible_start()
    assert page.evaluate('probes.at(-1).playerVars.origin')==URL
    page.evaluate('probes.at(-1).events.onAutoplayBlocked()')
    page.get_by_text('浏览器阻止了自动播放，请直接点按视频中的播放按钮').filter(visible=True).first.wait_for()
    assert page.evaluate('probes.at(-1).play')==1
    if w>h: page.get_by_role('button',name='模拟原生播放键').tap()
    else: toggle.tap()
    assert page.evaluate('probes.at(-1).play')==2
    page.evaluate('probes.at(-1).events.onStateChange({data:1,target:probes.at(-1).instance})')
    page.locator('button.player-toggle[aria-label="暂停"]').wait_for()
    page.screenshot(path=str(BASE/f'playing-{w}x{h}.png'))
    if h>w:
      # Use real elapsed time and the real built UI; the official API responses
      # are a controlled fixture rather than evidence of remote video playback.
      page.evaluate('probes.at(-1).events.onStateChange({data:3,target:probes.at(-1).instance})')
      panel=page.locator('.yt-playback-diagnostic')
      panel.get_by_text('视频已连接，但媒体连续缓冲或没有推进',exact=False).wait_for(timeout=23000)
      assert page.get_by_role('link',name='在 YouTube 打开').get_attribute('href')==sample['url']
      panel.get_by_role('button',name='复制诊断').tap()
      page.locator('.yt-diagnostic-text').wait_for()
      localdiag=json.loads(page.locator('.yt-diagnostic-text').inner_text())
      assert localdiag['videoId']==sample['videoId'] and localdiag['issue']=='stalled'
      assert localdiag['state']==3 and localdiag['timeSec']==0
      assert localdiag['noProgressSeconds']>=18
      page.screenshot(path=str(BASE/'watchdog-no-progress-390.png'))
      # A real progressing media clock, not the playing event alone, clears this.
      page.evaluate('probes.at(-1).events.onStateChange({data:1,target:probes.at(-1).instance})')
      panel.wait_for()
      page.evaluate('probes.at(-1).time=5')
      panel.wait_for(state='detached',timeout=6000)
      page.evaluate("Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>window.qaHidden?'hidden':'visible'});window.qaHidden=true;document.dispatchEvent(new Event('visibilitychange'))")
      assert page.evaluate('probes.at(-1).pause')>=1
      old=page.evaluate('probes.at(-1).play')
      page.evaluate("window.qaHidden=false;document.dispatchEvent(new Event('visibilitychange'))")
      page.wait_for_timeout(1300)
      assert page.evaluate('probes.at(-1).play')==old
      page.locator('button.player-toggle[aria-label="播放"]').tap()
      page.wait_for_function('probes.at(-1).play===3')
    page.evaluate('probes.at(-1).events.onError({data:153})')
    assert page.locator('.yt-embed-fallback').inner_text().find('来源（153）')>=0
    assert page.get_by_role('link',name='在 YouTube 打开').get_attribute('href')==sample['url']
    if h>w:
      previous=page.url
      page.locator('.yt-playback-diagnostic').get_by_role('button',name='查找发布方播客音频').tap()
      page.get_by_text('尚未确认是同一节目或同一音轨',exact=False).wait_for()
      page.get_by_text(publisher['title'],exact=True).wait_for()
      assert page.url==previous
      page.get_by_role('button',name='返回播放').tap()
      page.get_by_text('尚未确认是同一节目或同一音轨',exact=False).wait_for(state='detached')
    page.get_by_role('button',name='重新加载播放器').tap()
    page.wait_for_function('probes.length===2')
    page.evaluate('probes.at(-1).release()')
    complete_visible_start()
    page.evaluate('probes[0].events.onError({data:101})')
    page.locator('.yt-embed-fallback').wait_for(state='detached')
    page.get_by_role('tab',name='文稿').tap()
    page.locator('.player-page.is-text').wait_for()
    page.locator('.subtitle-scroll').wait_for()
    size=page.locator('.yt-embed-host').first.bounding_box()
    assert size['width']>=200 and size['height']>=200,size
    assert page.evaluate('probes.length')==2
    if w>h:
      page.evaluate('probes.at(-1).events.onStateChange({data:2,target:probes.at(-1).instance})')
      # Scroll by normal browser layout, then attempt the custom play button
      # with under half the actual video viewport in view.
      offscreen=page.locator('button.player-toggle').filter(visible=True).first
      offscreen.scroll_into_view_if_needed()
      rect=page.locator('.yt-embed-host').first.bounding_box()
      visible_height=max(0,min(h,rect['y']+rect['height'])-max(0,rect['y']))
      assert visible_height/rect['height']<=0.5,rect
      old=page.evaluate('probes.at(-1).play')
      offscreen.tap()
      page.locator('.yt-playback-diagnostic').get_by_text('播放器当前未充分显示',exact=False).wait_for()
      assert page.evaluate('probes.at(-1).play')==old
    page.screenshot(path=str(BASE/f'transcript-{w}x{h}.png'))
    page.get_by_role('button',name='收起').tap()
    page.locator('.mini-player-toggle').tap()
    page.wait_for_function('probes.length===3')
    page.evaluate('probes.at(-1).release()')
    complete_visible_start()
    if h>w:
      page.evaluate('probes.at(-1).events.onError({data:101})')
      page.locator('.yt-playback-diagnostic').get_by_role('button',name='查找发布方播客音频').tap()
      page.get_by_text('尚未确认是同一节目或同一音轨',exact=False).wait_for()
      page.get_by_text(publisher['title'],exact=True).tap()
      page.get_by_role('button',name='导入并听 '+sample['title'],exact=True).wait_for()
      assert '/talk/yt_' in page.url
      page.screenshot(path=str(BASE/'publisher-candidate-not-matched.png'))
      page.get_by_role('button',name='导入并听 '+sample['title'],exact=True).tap()
      page.wait_for_url('**/#/talk/custom_*')
      page.locator('.yt-embed-host').wait_for(state='detached')
      assert '/talk/custom_' in page.url
    assert not errors,errors
    print(json.dumps({'viewport':[w,h],'initialEarlyClicks':0,'onReadyPlayCalls':1,'blockedNoRetry':True,'manualPlayCalls':2,'error153':True,'retry':True,'staleIgnored':True,'transcriptHost':size,'sameIframeAcrossViews':True,'reopenedMiniPlayerOnTap':True,'watchdogRealElapsedAndRecovery':h>w,'hiddenNoAutomaticResume':h>w,'partiallyOffscreenBlocked':w>h,'publisherHintNoAutomaticIdentityMatch':h>w,'explicitIndependentRssImport':h>w,'pageerrors':errors},ensure_ascii=False),flush=True)
  except Exception:
    page.screenshot(path=str(BASE/f'failure-{w}x{h}.png'))
    print(page.url,page.locator('body').inner_text()[:1300],flush=True)
    raise
  finally: ctx.close();b.close()
with sync_playwright() as p:
  run(p,390,844)
  run(p,844,390)
