"""Playwright controlled IFrame-protocol acceptance. No production API calls, media download, or external account access. Build dist first. Optional CHROMIUM_EXECUTABLE and DAILY_LISTENING_BROWSER_RESULTS environment variables."""
from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlparse, unquote
import json,mimetypes,os,tempfile
BASE=Path(os.environ.get('DAILY_LISTENING_BROWSER_RESULTS') or tempfile.mkdtemp(prefix='daily-listening-youtube-qa-')).resolve()
BASE.mkdir(parents=True,exist_ok=True)
DIST=Path(__file__).resolve().parents[1]/'app/dist'
URL='http://daily-listening.audit.test'
sample={'videoId':'jNQXAC9IVRw','title':'Me at the zoo','author':'jawed','url':'https://www.youtube.com/watch?v=jNQXAC9IVRw','duration':19,'cover':''}
FAKE="""window.probes=[];window.YT={Player:class {constructor(el,opts){this.opts=opts;this.probe={videoId:opts.videoId,play:0,ready:false,events:opts.events,playerVars:opts.playerVars,instance:this};window.probes.push(this.probe);this.probe.release=()=>{this.probe.ready=true;opts.events.onReady({target:this})};}setPlaybackRate(){}getDuration(){return 19}getCurrentTime(){return 0}seekTo(){}pauseVideo(){}playVideo(){this.probe.play++}destroy(){this.probe.destroyed=true}}};window.onYouTubeIframeAPIReady?.();"""
def run(p,w,h):
  b=p.chromium.launch(executable_path=os.environ.get('CHROMIUM_EXECUTABLE') or None,headless=True,args=['--disable-dev-shm-usage'])
  ctx=b.new_context(viewport={'width':w,'height':h},is_mobile=True,has_touch=True,service_workers='block')
  page=ctx.new_page()
  page.set_default_timeout(10000)
  errors=[]
  page.on('pageerror',lambda e: errors.append(str(e)))
  def route(r):
    q=r.request; u=urlparse(q.url); path=unquote(u.path)
    if q.method not in ('GET','HEAD') or q.resource_type=='media':return r.abort()
    if q.url.startswith(URL):
      if path=='/api/youtube/search':return r.fulfill(json={'results':[sample]})
      if path.startswith('/api/'):return r.fulfill(status=503,json={'error':'isolated audit: no upstream writes'})
      dest=(DIST/('index.html' if path=='/' else path[1:])).resolve()
      if DIST.resolve() in dest.parents and dest.is_file():return r.fulfill(content_type=mimetypes.guess_type(str(dest))[0] or 'application/octet-stream',body=dest.read_bytes())
      return r.fulfill(status=404,body='')
    if u.netloc=='www.youtube.com' and path=='/iframe_api':return r.fulfill(content_type='application/javascript',body=FAKE)
    if q.url.startswith('blob:') or q.url.startswith('data:'):return r.continue_()
    return r.abort()
  ctx.route('**/*',route)
  try:
    page.goto(URL,wait_until='domcontentloaded')
    page.get_by_role('button',name='搜索或导入播客和视频').tap()
    page.get_by_text('YouTube',exact=True).tap()
    box=page.get_by_placeholder('搜索视频、节目、嘉宾，也可粘贴链接');box.fill('me at the zoo');box.press('Enter')
    page.get_by_role('button',name='导入 '+sample['title'],exact=True).tap()
    page.wait_for_function('Boolean(window.probes?.length)')
    toggle=page.locator('button.player-toggle').filter(visible=True).first
    assert toggle.is_enabled()
    toggle.tap()
    assert page.evaluate('probes.at(-1).play')==0
    page.evaluate('probes.at(-1).release()')
    page.wait_for_function('probes.at(-1).play===1')
    assert page.evaluate('probes.at(-1).playerVars.origin')==URL
    page.evaluate('probes.at(-1).events.onAutoplayBlocked()')
    page.get_by_text('浏览器阻止了自动播放，请直接点按视频中的播放按钮').filter(visible=True).first.wait_for()
    assert page.evaluate('probes.at(-1).play')==1
    toggle.tap()
    assert page.evaluate('probes.at(-1).play')==2
    page.evaluate('probes.at(-1).events.onStateChange({data:1,target:probes.at(-1).instance})')
    page.locator('button.player-toggle[aria-label="暂停"]').wait_for()
    page.screenshot(path=str(BASE/f'playing-{w}x{h}.png'))
    page.evaluate('probes.at(-1).events.onError({data:153})')
    assert page.locator('.yt-embed-fallback').inner_text().find('来源（153）')>=0
    assert page.get_by_role('link',name='在 YouTube 打开').get_attribute('href')==sample['url']
    page.get_by_role('button',name='重新加载播放器').tap()
    page.wait_for_function('probes.length===2')
    page.evaluate('probes.at(-1).release()')
    page.wait_for_function('probes.at(-1).play===1')
    page.evaluate('probes[0].events.onError({data:101})')
    page.locator('.yt-embed-fallback').wait_for(state='detached')
    page.get_by_role('tab',name='文稿').tap()
    page.locator('.player-page.is-text').wait_for()
    page.locator('.subtitle-scroll').wait_for()
    size=page.locator('.yt-embed-host').first.bounding_box()
    assert size['width']>=200 and size['height']>=200,size
    assert page.evaluate('probes.length')==2
    page.screenshot(path=str(BASE/f'transcript-{w}x{h}.png'))
    page.get_by_role('button',name='收起').tap()
    page.locator('.mini-player-toggle').tap()
    page.wait_for_function('probes.length===3')
    page.evaluate('probes.at(-1).release()')
    page.wait_for_function('probes.at(-1).play===1')
    assert not errors,errors
    print(json.dumps({'viewport':[w,h],'initialEarlyClicks':0,'onReadyPlayCalls':1,'blockedNoRetry':True,'manualPlayCalls':2,'error153':True,'retry':True,'staleIgnored':True,'transcriptHost':size,'sameIframeAcrossViews':True,'reopenedMiniPlayerOnTap':True,'pageerrors':errors},ensure_ascii=False),flush=True)
  except Exception:
    page.screenshot(path=str(BASE/f'failure-{w}x{h}.png'))
    print(page.url,page.locator('body').inner_text()[:1300],flush=True)
    raise
  finally: ctx.close();b.close()
with sync_playwright() as p:
  run(p,390,844)
  run(p,844,390)
