import { useEffect, useRef } from 'react'
import lightGallery, { type LightGallery } from 'lightgallery'
import { highlightArticleCode } from '../lib/articleCode'
import { escapeHtml, toSafeImageUrl } from '../lib/html'

/**
 * Hook to enhance content rendering with syntax highlighting and image gallery.
 *
 * Integrates:
 * - highlight.js for code syntax highlighting
 * - lightgallery.js for image viewing
 *
 * @param content - The HTML content to render (used as dependency for re-initialization)
 */
export function useContentRenderer(content?: string) {
  const contentRef = useRef<HTMLDivElement>(null)
  const galleryRef = useRef<LightGallery | null>(null)

  useEffect(() => {
    if (!contentRef.current) return

    highlightArticleCode(contentRef.current)

    const article = contentRef.current
    article.querySelectorAll('table').forEach((table) => {
      if (table.parentElement?.classList.contains('article-table-scroll')) return
      const wrapper = document.createElement('div')
      wrapper.className = 'article-table-scroll'
      table.before(wrapper)
      wrapper.appendChild(table)
    })

    article.querySelectorAll('img').forEach((img) => {
      const media = img.parentElement?.tagName === 'PICTURE' ? img.parentElement : img
      if (media.closest('a')) return
      const safeUrl = toSafeImageUrl(img.getAttribute('src') || img.currentSrc)
      if (!safeUrl) return

      const anchor = document.createElement('a')
      anchor.href = safeUrl
      anchor.rel = 'noopener noreferrer'
      anchor.className = 'glean-lg-item'
      anchor.setAttribute('data-src', safeUrl)
      if (img.alt) {
        anchor.setAttribute('data-sub-html', `<h4>${escapeHtml(img.alt)}</h4>`)
      }
      media.before(anchor)
      anchor.appendChild(media)
    })

    if (article.querySelector('a.glean-lg-item')) {
      galleryRef.current = lightGallery(article, {
        selector: 'a.glean-lg-item',
        getCaptionFromTitleOrAlt: false,
        speed: 500,
        download: true,
        counter: true,
        thumbnail: true,
        animateThumb: true,
      })
    }

    // Cleanup function
    return () => {
      if (galleryRef.current) {
        galleryRef.current.destroy()
        galleryRef.current = null
      }
    }
  }, [content])

  return contentRef
}
