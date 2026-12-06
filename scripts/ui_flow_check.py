import json,re,os
from pathlib import Path
from playwright.sync_api import sync_playwright
base=os.environ.get('UI_BASE_URL','http://127.0.0.1:43220')
video={'videoId':'-d1dvrj_fMk','title':'UI video fixture','author':'Test','duration':30,'cover':'','audioUrl':'','sourceUrl':'https://youtu.be/-d1dvrj_fMk','sentences':[{'i':0,'start':0,'end':3,'en':'The compressor is running.','zh':'压缩机正在运行。'}],'hasCaptions':True}
feed={'show':{'title':'UI feed fixture','author':'Test','artwork':'','description':'','feedUrl':'https://feed.example/rss'},'episodes':[{'id':'ui-episode','title':'UI episode fixture','date':'2026-12-06','duration':30,'audioUrl':'https://audio.example/ui.mp3','cover':'','description':''}]}
checks=[]
with sync_playwright() as p:
 b=p.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'),args=['--no-sandbox'])
 c=b.new_context(**p.devices['iPhone 15 Pro'],accept_downloads=True)
 c.add_init_script("localStorage.setItem('dtl.settings',JSON.stringify({playerView:'text'}))")
 page=c.new_page(); errors=[]; page.on('pageerror',lambda e:errors.append(str(e)))
 page.route('**/api/youtube/import?*',lambda r:r.fulfill(json=video))
 page.route('**/api/podcasts/feed?*',lambda r:r.fulfill(json=feed))
 page.route('**/api/ai/explain-sentence',lambda r:r.fulfill(content_type='text/event-stream',body='data: '+json.dumps({'type':'done','parsed':{'translation':'测试译文','backbone':'The compressor is running.','clauses':[],'keyPhrases':[],'nuance':''}})+'\n\n'))
 page.route('**/api/ai/extract-vocab',lambda r:r.fulfill(json={'items':[]}))
 def menu(label): page.get_by_role('button',name=label,exact=True).click()
 def off():
  menu('添加方式与推荐');page.get_by_role('menuitemcheckbox',name='导入后播放').click()
 def paste(locator,url):locator.evaluate("(el,url)=>{const d=new DataTransfer();d.setData('text',url);el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:d}))}",url)
 page.goto(base+'/#/programs');page.locator('.episode-row').first.wait_for()
 menu('筛选节目');page.get_by_role('menuitemradio',name='BBC',exact=True).click();assert 'tab=bbc' in page.url
 menu('筛选节目');page.get_by_role('menuitemradio',name='未听',exact=True).click();assert 'filter=unlistened' in page.url
 checks.append('channel and listening filters')
 menu('搜索或导入播客');paste(page.get_by_role('searchbox',name='搜索播客节目'),'https://youtu.be/-d1dvrj_fMk?si=test')
 page.get_by_text('UI video fixture',exact=True).wait_for();off();page.get_by_role('button',name='导入到列表',exact=True).click()
 page.get_by_role('status').filter(has_text='已导入 UI video fixture').wait_for();assert '/programs' in page.url
 checks.append('paste YouTube across modes; import without playback')
 page.keyboard.press('Escape');menu('搜索或导入播客');paste(page.get_by_role('searchbox',name='搜索播客节目'),'https://feed.example/rss')
 page.get_by_text('UI episode fixture',exact=True).wait_for();off();page.get_by_role('button',name='仅导入 UI episode fixture',exact=True).click()
 page.get_by_role('status').filter(has_text='已导入 UI episode fixture').wait_for()
 menu('添加方式与推荐');page.get_by_role('menuitemcheckbox',name='导入后播放').click()
 page.get_by_role('button',name='打开 UI episode fixture',exact=True).click();page.wait_for_url('**/#/talk/**');checks.append('RSS import-only and playback from result row')
 page.goto(base+'/#/programs');menu('搜索或导入播客');off();menu('添加方式与推荐')
 with page.expect_file_chooser() as chooser:page.get_by_role('menuitem',name='导入本地音频',exact=True).click()
 chooser.value.set_files({'name':'UI local fixture.wav','mimeType':'audio/wav','buffer':b'audio fixture'})
 page.get_by_role('status').filter(has_text='已导入').wait_for();checks.append('local upload from menu')
 page.keyboard.press('Escape');page.goto(base+'/#/books');page.locator('.book-tile-open').first.wait_for()
 page.locator('.book-tile-open').first.click();page.locator('.reader-sentence').first.wait_for()
 page.locator('.reader-sentence').first.evaluate("el=>{const r=document.createRange();r.selectNodeContents(el);const s=window.getSelection();s.removeAllRanges();s.addRange(r);document.dispatchEvent(new Event('selectionchange'))}")
 page.locator('.reader-selection-bar button').click();page.get_by_role('heading',name='AI 长难句精析',exact=True).wait_for();page.get_by_text('测试译文',exact=True).wait_for();page.keyboard.press('Escape')
 page.locator('.reader-sentence').first.focus();page.keyboard.press('Enter');page.get_by_role('heading',name='AI 长难句精析',exact=True).wait_for();page.keyboard.press('Escape')
 checks.append('native text selection and Enter sentence analysis')
 menu('目录');page.get_by_role('heading',name='目录（2 章）',exact=True).wait_for();page.keyboard.press('Escape')
 menu('阅读选项');page.get_by_role('menuitem',name='排版设置',exact=True).click();page.get_by_role('heading',name='阅读排版',exact=True).wait_for();page.keyboard.press('Escape')
 menu('阅读选项');page.get_by_role('menuitem',name='提取本章词汇',exact=True).click();page.get_by_role('heading',name='本章高价值词精提',exact=True).wait_for();page.keyboard.press('Escape');checks.append('contents, typography and chapter vocabulary')
 page.goto(base+'/#/books');menu('书架选项');page.get_by_role('menuitem',name='管理书籍',exact=True).click();assert page.locator('.book-tile-del').count()>0
 page.locator('.book-tile-del').first.click();page.get_by_role('button',name='取消',exact=True).click();assert page.locator('.book-tile-open').count()==2
 page.locator('.book-tile-del').first.click();page.get_by_role('button',name='确认删除',exact=True).click();page.wait_for_function("()=>document.querySelectorAll('.book-tile-open').length===1");checks.append('library cancel/confirm deletion')
 page.goto(base+'/#/me');page.get_by_role('button',name=re.compile('学习偏好')).click()
 page.get_by_role('button',name=re.compile('每天新词')).click();page.get_by_role('heading',name='每天新词',exact=True).wait_for();page.get_by_role('button',name='返回',exact=True).click();page.wait_for_url('**/#/me')
 menu('数据与应用选项')
 with page.expect_download() as d:page.get_by_role('menuitem',name='导出学习记录',exact=True).click()
 backup=Path(d.value.path()).read_bytes();assert json.loads(backup)['format']=='daily-listening-backup'
 menu('数据与应用选项')
 with page.expect_file_chooser() as chooser:page.get_by_role('menuitem',name='导入学习记录',exact=True).click()
 chooser.value.set_files({'name':'backup.json','mimeType':'application/json','buffer':backup});page.get_by_role('status').filter(has_text='已导入').wait_for();checks.append('learning preferences, backup export/import')
 page.goto(base+'/#/programs');page.locator('.episode-row').first.click();page.locator('.subtitle-word').first.wait_for()
 menu('播放选项');page.get_by_role('menuitem',name='本集词汇',exact=True).click();page.locator('.app-sheet-title').filter(has_text='本集词汇').wait_for();page.keyboard.press('Escape')
 menu('播放选项');page.get_by_role('menuitem',name='收藏节目',exact=True).click();assert len(page.evaluate("JSON.parse(localStorage.getItem('dtl.favorites'))"))==1
 menu('播放选项');page.get_by_role('menuitem',name=re.compile('播放设置')).click()
 page.get_by_role('radiogroup',name='播放速度',exact=True).get_by_role('radio',name='1.5',exact=True).click();assert page.evaluate("JSON.parse(localStorage.getItem('dtl.settings')).rate")==1.5
 page.get_by_role('radiogroup',name='音质',exact=True).wait_for();page.keyboard.press('Escape');checks.append('episode words, favorite, speed and quality settings')
 assert not errors,errors
 print(json.dumps({'checks':checks,'pageErrors':errors},ensure_ascii=False,indent=2));b.close()
