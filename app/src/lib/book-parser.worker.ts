/**
 * Off-main-thread EPUB / TXT / Markdown 解析 Worker（0ms 主线程卡顿）。
 * EPUB 使用 fflate 纯 JS 极速解压，提取元数据、封面与按 Spine 排序的章节正文。
 */
import { unzipSync, strFromU8 } from 'fflate'

export interface ParsedChapter {
  title: string
  paragraphs: string[]
  wordCount: number
}

export interface ParsedBookResult {
  title: string
  author: string
  format: 'epub' | 'txt' | 'md'
  cover?: string
  chapters: ParsedChapter[]
  wordCount: number
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&ldquo;/gi, '“')
    .replace(/&rdquo;/gi, '”')
    .replace(/&lsquo;/gi, '‘')
    .replace(/&rsquo;/gi, '’')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
}

function countWords(text: string): number {
  const m = text.match(/[A-Za-z0-9'-]+/g)
  return m ? m.length : 0
}

function htmlToChapter(html: string, fallbackTitle: string): ParsedChapter {
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
  const rawBody = bodyMatch ? bodyMatch[1] : html

  // Extract chapter heading before stripping tags
  const headingMatch = rawBody.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i)
    ?? html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const heading = headingMatch
    ? decodeEntities(headingMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    : ''

  const cleaned = rawBody
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '')
    .replace(/<\/(p|div|h[1-6]|li|blockquote|section|article|tr|br)\s*>/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')

  const paragraphs = decodeEntities(cleaned)
    .split(/\n{2,}/)
    .map(p => p.replace(/\s+/g, ' ').trim())
    .filter(p => p.length > 0)

  const title = heading && heading.length <= 120 ? heading : fallbackTitle
  // Remove duplicated heading if identical to first paragraph
  if (paragraphs.length > 1 && paragraphs[0].toLowerCase() === title.toLowerCase()) {
    paragraphs.shift()
  }

  const wordCount = paragraphs.reduce((acc, p) => acc + countWords(p), 0)
  return { title, paragraphs, wordCount }
}

function resolveRelativePath(baseFile: string, relativePath: string): string {
  const cleanRel = decodeURIComponent(relativePath.split('#')[0].split('?')[0])
  if (cleanRel.startsWith('/')) return cleanRel.slice(1)
  const baseParts = baseFile.split('/').slice(0, -1)
  for (const seg of cleanRel.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') baseParts.pop()
    else baseParts.push(seg)
  }
  return baseParts.join('/')
}

function u8ToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function parseEpub(buffer: ArrayBuffer, fileName: string): ParsedBookResult {
  const files = unzipSync(new Uint8Array(buffer))
  const lookup = (path: string): Uint8Array | undefined => {
    if (files[path]) return files[path]
    const lower = path.toLowerCase()
    const key = Object.keys(files).find(k => k.toLowerCase() === lower)
    return key ? files[key] : undefined
  }

  const containerBytes = lookup('META-INF/container.xml')
  let opfPath = ''
  if (containerBytes) {
    const containerXml = strFromU8(containerBytes)
    const m = containerXml.match(/full-path=["']([^"']+)["']/i)
    if (m) opfPath = m[1]
  }
  if (!opfPath) {
    opfPath = Object.keys(files).find(k => k.toLowerCase().endsWith('.opf')) ?? ''
  }
  if (!opfPath) throw new Error('无法识别 EPUB 目录结构（缺少 OPF 文件）')

  const opfBytes = lookup(opfPath)
  if (!opfBytes) throw new Error('EPUB 元数据文件损坏')
  const opf = strFromU8(opfBytes)

  const titleMatch = opf.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i)
  const authorMatch = opf.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i)
  const title = titleMatch
    ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, '')).trim()
    : fileName.replace(/\.epub$/i, '')
  const author = authorMatch
    ? decodeEntities(authorMatch[1].replace(/<[^>]+>/g, '')).trim()
    : 'Unknown Author'

  // Parse manifest items: id -> { href, mediaType, properties }
  const manifest = new Map<string, { href: string; mediaType: string; properties: string }>()
  const itemRe = /<item\b([^>]+)\/?>/gi
  let m: RegExpExecArray | null
  while ((m = itemRe.exec(opf))) {
    const attrs = m[1]
    const id = attrs.match(/\bid=["']([^"']+)["']/i)?.[1]
    const href = attrs.match(/\bhref=["']([^"']+)["']/i)?.[1]
    const mediaType = attrs.match(/\bmedia-type=["']([^"']+)["']/i)?.[1] ?? ''
    const properties = attrs.match(/\bproperties=["']([^"']+)["']/i)?.[1] ?? ''
    if (id && href) manifest.set(id, { href, mediaType, properties })
  }

  // Try to extract cover image (<= 800KB to keep IndexedDB nimble)
  let cover: string | undefined
  const metaCoverId = opf.match(/<meta[^>]*name=["']cover["'][^>]*content=["']([^"']+)["']/i)?.[1]
    ?? opf.match(/<meta[^>]*content=["']([^"']+)["'][^>]*name=["']cover["']/i)?.[1]
  let coverItem = metaCoverId ? manifest.get(metaCoverId) : undefined
  if (!coverItem) {
    for (const item of manifest.values()) {
      if (item.properties.includes('cover-image') || (item.mediaType.startsWith('image/') && /cover/i.test(item.href))) {
        coverItem = item
        break
      }
    }
  }
  if (coverItem && coverItem.mediaType.startsWith('image/')) {
    const coverPath = resolveRelativePath(opfPath, coverItem.href)
    const coverBytes = lookup(coverPath)
    if (coverBytes && coverBytes.length < 900_000) {
      cover = `data:${coverItem.mediaType};base64,${u8ToBase64(coverBytes)}`
    }
  }

  // Parse spine order
  const spineIds: string[] = []
  const itemrefRe = /<itemref\b([^>]+)\/?>/gi
  while ((m = itemrefRe.exec(opf))) {
    const idref = m[1].match(/\bidref=["']([^"']+)["']/i)?.[1]
    if (idref) spineIds.push(idref)
  }

  const chapters: ParsedChapter[] = []
  for (let i = 0; i < spineIds.length; i++) {
    const item = manifest.get(spineIds[i])
    if (!item) continue
    if (!/html|xml/i.test(item.mediaType) && !/\.(x?html?|xml)$/i.test(item.href)) continue
    const chapterPath = resolveRelativePath(opfPath, item.href)
    const bytes = lookup(chapterPath)
    if (!bytes) continue
    const html = strFromU8(bytes)
    const parsed = htmlToChapter(html, `Chapter ${chapters.length + 1}`)
    // Skip empty/decorative cover pages with < 8 words
    if (parsed.wordCount >= 8 && parsed.paragraphs.length > 0) {
      chapters.push(parsed)
    }
  }

  if (!chapters.length) throw new Error('未能在 EPUB 中提取出可读文本章节')
  const wordCount = chapters.reduce((acc, ch) => acc + ch.wordCount, 0)
  return { title, author, format: 'epub', cover, chapters, wordCount }
}

function parsePlainText(rawText: string, fileName: string, format: 'txt' | 'md'): ParsedBookResult {
  const title = fileName.replace(/\.(txt|md|markdown)$/i, '').replace(/[_-]+/g, ' ').trim() || 'Untitled Book'
  const normalized = rawText.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')

  const headingRe = format === 'md'
    ? /^#{1,3}\s+(.+)$/
    : /^(?:chapter|part|book|section|prologue|epilogue|act)\s+[0-9ivxlcdm]+.*$/i

  const sections: { title: string; body: string[] }[] = []
  let current = { title: 'Chapter 1', body: [] as string[] }

  for (const line of lines) {
    const trimmed = line.trim()
    const match = trimmed.match(headingRe)
    if (match && trimmed.length < 110) {
      if (current.body.some(l => l.trim().length > 0)) {
        sections.push(current)
      }
      current = { title: (match[1] ?? trimmed).replace(/^#+\s*/, '').trim(), body: [] }
    } else {
      current.body.push(line)
    }
  }
  if (current.body.some(l => l.trim().length > 0)) sections.push(current)

  const chapters: ParsedChapter[] = []
  for (const sec of sections) {
    const joined = sec.body.join('\n')
    const rawParas = joined
      .split(/\n{2,}/)
      .map(p => p.replace(/^[-*>]+\s+/, '').replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)

    if (!rawParas.length) continue

    // If a single section is huge (>2200 words without sub-headings), split into readable parts
    let bucket: string[] = []
    let bucketWords = 0
    let subPart = 1
    for (const para of rawParas) {
      const w = countWords(para)
      if (bucketWords > 0 && bucketWords + w > 2200) {
        chapters.push({
          title: subPart === 1 && sec.title !== 'Chapter 1' ? sec.title : `${sec.title} · Part ${subPart}`,
          paragraphs: bucket,
          wordCount: bucketWords,
        })
        bucket = []
        bucketWords = 0
        subPart++
      }
      bucket.push(para)
      bucketWords += w
    }
    if (bucket.length) {
      chapters.push({
        title: subPart === 1 ? sec.title : `${sec.title} · Part ${subPart}`,
        paragraphs: bucket,
        wordCount: bucketWords,
      })
    }
  }

  if (!chapters.length) throw new Error('文件内容为空，无法导入')
  const wordCount = chapters.reduce((acc, ch) => acc + ch.wordCount, 0)
  return { title, author: 'Imported Text', format, chapters, wordCount }
}

self.onmessage = (event: MessageEvent<{ id: number; name: string; buffer: ArrayBuffer }>) => {
  const { id, name, buffer } = event.data
  try {
    const lower = name.toLowerCase()
    let result: ParsedBookResult
    if (lower.endsWith('.epub')) {
      result = parseEpub(buffer, name)
    } else {
      const text = new TextDecoder('utf-8').decode(buffer)
      result = parsePlainText(text, name, lower.endsWith('.md') || lower.endsWith('.markdown') ? 'md' : 'txt')
    }
    self.postMessage({ id, ok: true, result })
  } catch (error) {
    self.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : '书籍解析失败，请确认文件格式有效',
    })
  }
}
