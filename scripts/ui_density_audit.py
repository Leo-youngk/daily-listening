import json,sys,os
from pathlib import Path
from playwright.sync_api import sync_playwright
base=os.environ.get('UI_BASE_URL','http://127.0.0.1:43220')
label=sys.argv[1]
with sync_playwright() as p:
 b=p.chromium.launch(executable_path=os.environ.get('BROWSER_EXECUTABLE'),args=['--no-sandbox'])
 c=b.new_context(**p.devices['iPhone 15 Pro'])
 c.add_init_script("localStorage.setItem('dtl.settings',JSON.stringify({playerView:'text'}))")
 page=c.new_page(); errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
 def measure(name,selector):
  root=page.locator(selector).last;root.wait_for()
  result=root.evaluate('''root=>{const visible=e=>!!(e.getBoundingClientRect().width&&e.getBoundingClientRect().height)&&getComputedStyle(e).visibility!=='hidden';const content='.episode-list,.books-grid,.subtitle-list,.reader-content,.notes-list';const all=[...root.querySelectorAll('button,[role="tab"],[role="slider"],input:not([type="file"]),[role="menuitem"],summary')].filter(visible);return {controls:all.filter(e=>!e.closest(content)||e.matches('.episode-row-delete,.book-tile-del')).length,icons:[...root.querySelectorAll('svg')].filter(visible).filter(e=>!e.closest(content)).length,copy:[...root.querySelectorAll('p,small')].filter(visible).filter(e=>!e.closest(content)).length,labels:all.filter(e=>!e.closest(content)).map(e=>e.getAttribute('aria-label')||e.textContent?.trim())}}''')
  if os.environ.get('UI_SCREENSHOTS'): page.screenshot(path=f'/tmp/ui-{label}-{name}.png',full_page=False)
  out[name]=result
 out={}
 page.goto(base+'/#/programs'); page.locator('.episode-row').first.wait_for()
 measure('programs','.programs-page')
 page.get_by_role('button',name='搜索或导入播客',exact=True).click()
 measure('import','.podcast-import-sheet')
 page.keyboard.press('Escape')
 page.goto(base+'/#/books');page.locator('.book-tile-open').first.wait_for()
 measure('books','.books-page')
 page.locator('.book-tile-open').first.click();page.locator('.reader-topbar').wait_for()
 measure('reader','.reader-shell')
 page.goto(base+'/#/me');page.locator('.me-stats').wait_for();measure('me','.me-page')
 page.goto(base+'/#/programs');page.locator('.episode-row').first.click();page.locator('.player-page').wait_for();page.locator('.subtitle-word').first.wait_for()
 measure('player','.player-page')
 page.locator('.subtitle-word').first.click();page.locator('.dict-word').wait_for();measure('dictionary','.dict-sheet')
 print(json.dumps({'screens':out,'errors':errors},ensure_ascii=False,indent=2));b.close()
