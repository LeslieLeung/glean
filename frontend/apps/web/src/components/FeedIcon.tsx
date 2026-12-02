import { useState, type ImgHTMLAttributes } from 'react'
import type { FeedSourceType } from '@glean/types'
import { cn } from '@glean/ui'
import { Bot, Rss } from 'lucide-react'
import { toSafeImageUrl } from '../lib/html'

interface FeedIconProps {
  src: string | null | undefined
  sourceType?: FeedSourceType
  className: string
  fallbackClassName?: string
  loading?: ImgHTMLAttributes<HTMLImageElement>['loading']
}

export function FeedIcon({
  src,
  sourceType,
  className,
  fallbackClassName,
  loading,
}: FeedIconProps) {
  const url = toSafeImageUrl(src)

  return (
    <span
      aria-hidden="true"
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden',
        className
      )}
    >
      <FeedIconContent
        key={url}
        url={url}
        sourceType={sourceType}
        fallbackClassName={fallbackClassName}
        loading={loading}
      />
    </span>
  )
}

function FeedIconContent({
  url,
  sourceType,
  fallbackClassName,
  loading,
}: Pick<FeedIconProps, 'sourceType' | 'fallbackClassName' | 'loading'> & { url?: string }) {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>('loading')
  const FallbackIcon = sourceType === 'virtual' ? Bot : Rss

  return (
    <>
      {url && status !== 'failed' && (
        <img
          src={url}
          alt=""
          className={cn(
            'absolute inset-0 size-full object-cover',
            status !== 'loaded' && 'invisible'
          )}
          loading={loading}
          draggable={false}
          onLoad={() => setStatus('loaded')}
          onError={() => setStatus('failed')}
        />
      )}
      {status !== 'loaded' && (
        <FallbackIcon className={cn('text-muted-foreground size-full', fallbackClassName)} />
      )}
    </>
  )
}
