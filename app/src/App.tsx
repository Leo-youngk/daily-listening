import { Activity, Suspense, lazy, useEffect, useMemo, useState } from 'react'
import { useHashRoute, parseRoute } from './hooks/useHashRoute'
import { pruneEpisodes } from './lib/storage'
import { importLegacyVocab } from './lib/migrate'
import { catchUpEngineEpisodes } from './lib/engine-client'
import { useCatalog } from './store/PlayerContext'
import TabBar from './components/TabBar'
import MiniPlayer from './components/MiniPlayer'
import UpdateBanner from './components/UpdateBanner'
import StorageAlert from './components/StorageAlert'
import Programs from './pages/Programs'
import Player from './pages/Player'
import Words from './pages/Words'
import WordDetail from './pages/WordDetail'
import Review from './pages/Review'
import Me from './pages/Me'
import TabPage from './components/TabPage'

const Books = lazy(() => import('./pages/Books'))
const BookReader = lazy(() => import('./pages/BookReader'))

const TAB_PAGES = new Set(['programs', 'books', 'words', 'me'])
/** 全屏页盖在 Tab 页上面（导航栈）：下面的列表不卸载，返回时位置、已展开条数、筛选与搜索词都还在 */
const OVERLAY_PAGES = new Set(['talk', 'review', 'word', 'book'])
const HOME = parseRoute('/')

function RouteFallback() {
  return (
    <div className="route-fallback" aria-busy="true">
      <span className="route-fallback-dot" />
    </div>
  )
}

export default function App() {
  const hash = useHashRoute()
  const route = useMemo(() => parseRoute(hash), [hash])
  const { manifest, canPruneEpisodes } = useCatalog()
  const overlay = OVERLAY_PAGES.has(route.page)

  // 全屏页打开期间，下面继续显示进入前的那个 Tab 页
  const [lastTabRoute, setLastTabRoute] = useState(() => (overlay ? HOME : route))
  if (!overlay && lastTabRoute !== route) setLastTabRoute(route)
  const shell = overlay ? lastTabRoute : route
  const tab = TAB_PAGES.has(shell.page) ? shell.page : 'programs'

  // 旧版生词本一次性导入 IndexedDB
  useEffect(() => {
    importLegacyVocab().catch(error => console.error('legacy vocab import failed', error))
  }, [])

  // 云端引擎在应用关闭期间继续工作：启动和回到前台时把已完成的字幕与译文同步到本机
  useEffect(() => {
    const sync = () => { if (!document.hidden) void catchUpEngineEpisodes().catch(() => {}) }
    const timer = setTimeout(sync, 1500)
    document.addEventListener('visibilitychange', sync)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [])

  // 空闲时静默预热阅读模块，切换 Tab / 打开书架零等待
  useEffect(() => {
    const prefetch = () => {
      void import('./pages/Books')
    }
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(prefetch, { timeout: 2000 })
      return () => window.cancelIdleCallback(id)
    }
    const id = setTimeout(prefetch, 600)
    return () => clearTimeout(id)
  }, [])

  // 节目换代：清掉已下架节目的进度与收藏（已包含自定义导入的播客 slug）
  useEffect(() => {
    if (canPruneEpisodes) pruneEpisodes(new Set(manifest.map(item => item.slug)))
  }, [manifest, canPruneEpisodes])

  return (
    <>
      <UpdateBanner />
      <StorageAlert />
      <div className="app-shell" inert={overlay} aria-hidden={overlay || undefined}>
        <Activity mode={tab === 'programs' && !overlay ? 'visible' : 'hidden'}>
          <TabPage pageKey="programs" active={tab === 'programs' && !overlay}>
            <Programs query={tab === 'programs' ? shell.query : undefined} />
          </TabPage>
        </Activity>
        <Activity mode={tab === 'books' && !overlay ? 'visible' : 'hidden'}>
          <TabPage pageKey="books" active={tab === 'books' && !overlay}>
            <Suspense fallback={<RouteFallback />}>
              <Books />
            </Suspense>
          </TabPage>
        </Activity>
        <Activity mode={tab === 'words' && !overlay ? 'visible' : 'hidden'}>
          <TabPage pageKey="words" active={tab === 'words' && !overlay}>
            <Words query={tab === 'words' ? shell.query : undefined} />
          </TabPage>
        </Activity>
        <Activity mode={tab === 'me' && !overlay ? 'visible' : 'hidden'}>
          <TabPage pageKey={`me/${shell.param}`} active={tab === 'me' && !overlay}>
            <Me sub={shell.param || undefined} />
          </TabPage>
        </Activity>
        {/* 迷你播放器与底栏悬浮在内容上方，列表从毛玻璃下面滚过去 */}
        <Activity mode={overlay ? 'hidden' : 'visible'}>
          <div className="app-dock">
            {!overlay && <MiniPlayer />}
            <TabBar page={tab} />
          </div>
        </Activity>
      </div>
      {overlay && (
        <div className="app-overlay">
          {route.page === 'talk' ? (
            <Player key={route.param} slug={route.param} />
          ) : route.page === 'book' ? (
            <Suspense fallback={<RouteFallback />}>
              <BookReader key={route.param} bookId={decodeURIComponent(route.param)} />
            </Suspense>
          ) : route.page === 'review' ? (
            <Review />
          ) : (
            <WordDetail key={route.param} term={decodeURIComponent(route.param)} browseId={route.query.get('browse') ?? undefined} />
          )}
        </div>
      )}
    </>
  )
}
