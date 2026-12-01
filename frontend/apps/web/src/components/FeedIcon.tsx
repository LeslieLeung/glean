import { useState, type ImgHTMLAttributes } from 'react'
import { cn } from '@glean/ui'
import { Rss } from 'lucide-react'
import { toSafeImageUrl } from '../lib/html'

interface FeedIconProps {
  src: string | null | undefined
  className: string
  fallbackClassName?: string
  loading?: ImgHTMLAttributes<HTMLImageElement>['loading']
}

export function FeedIcon({ src, className, fallbackClassName, loading }: FeedIconProps) {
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
        fallbackClassName={fallbackClassName}
        loading={loading}
      />
    </span>
  )
}

function FeedIconContent({
  url,
  fallbackClassName,
  loading,
}: Pick<FeedIconProps, 'fallbackClassName' | 'loading'> & { url?: string }) {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>('loading')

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
        <Rss className={cn('text-muted-foreground size-full', fallbackClassName)} />
      )}
    </>
  )
}
