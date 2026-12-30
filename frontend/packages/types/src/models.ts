/**
 * Domain model type definitions.
 *
 * These types correspond to the backend database models
 * and are used throughout the frontend application.
 */

/** User settings */
export interface UserSettings {
  read_later_days?: number // Days until read later items expire (0 = never)
  show_read_later_remaining?: boolean // Show remaining time in read later list
  keyboard_navigation?: boolean // Use arrow keys / j/k to navigate between entries
  show_relative_dates?: boolean
  show_unread_counts?: boolean
  show_jev_ai_label?: boolean
  show_jev_content_type?: boolean
  show_jev_confidence?: boolean
}

/** User account information */
export interface User {
  id: string
  email: string | null // Email can be null for OAuth users without email scope
  name: string | null
  username: string | null // Username (e.g., preferred_username from OIDC)
  phone: string | null // Phone number (e.g., phone_number from OIDC)
  avatar_url: string | null
  is_active: boolean
  is_verified: boolean
  has_local_password?: boolean
  primary_auth_provider?: string | null // Authentication provider (local, oidc, etc.)
  settings: UserSettings | null
  created_at: string
}

/** User update request */
export interface UserUpdateRequest {
  name?: string
  avatar_url?: string | null
  settings?: UserSettings
}

/** RSS feed status */
export enum FeedStatus {
  ACTIVE = 'active',
  ERROR = 'error',
  DISABLED = 'disabled',
}

/** Feed source type */
export type FeedSourceType = 'rss' | 'virtual'

/** Per-feed configuration for virtual (push-ingested) feeds */
export interface VirtualFeedIngestConfig {
  default_author?: string | null
  enable_embedding?: boolean
  skip_classification?: boolean
  auto_fetch_fulltext?: boolean
  retention_max_entries?: number | null
}

/** RSS or virtual feed */
export interface Feed {
  id: string
  url: string
  source_type?: FeedSourceType
  owner_user_id?: string | null
  ingest_config?: VirtualFeedIngestConfig | null
  title: string | null
  site_url: string | null
  description: string | null
  icon_url: string | null
  language: string | null
  status: FeedStatus
  error_count: number
  fetch_error_message: string | null
  last_success_at: string | null
  last_fetched_at: string | null
  last_entry_at: string | null
  created_at: string
  updated_at: string
}

/** User subscription to a feed */
export interface Subscription {
  id: string
  user_id: string
  feed_id: string
  custom_title: string | null
  folder_id: string | null
  created_at: string
  feed: Feed
  unread_count: number
  auto_read_ads?: boolean
}

/** Feed entry (article) */
export interface EntryClassification {
  label: 'human' | 'ai'
  score: number
  model_id: string
  provider?: string | null
  content: { label: string; name: string; confidence: number } | null
}

export interface Entry {
  id: string
  feed_id: string
  guid: string
  url: string
  title: string
  author: string | null
  content: string | null
  summary: string | null
  published_at: string | null
  created_at: string
  classification?: EntryClassification | null
  classification_status?: 'pending' | 'done' | 'skipped' | 'failed' | null
}

/** Entry with user state */
export interface EntryWithState extends Entry {
  fulltext_pending?: boolean | null
  is_read: boolean
  is_liked: boolean | null // true = liked, false = disliked, null = no feedback
  read_later: boolean
  read_later_until: string | null // ISO date string when read later expires
  read_at: string | null
  is_bookmarked: boolean
  bookmark_id: string | null
  // Feed info for display in aggregated views
  feed_title: string | null
  feed_icon_url: string | null
  // M3: Preference score
  preference_score: number | null // 0-100 recommendation score
  recommendation_reason?:
    | 'publication'
    | 'liked'
    | 'disliked'
    | 'similar_liked'
    | 'similar_disliked'
    | 'advertisement'
    | null
  debug_info: ScoreDebugInfo | null // Debug information (if debug mode enabled)
}

// M2: Folder types
export type FolderType = 'feed' | 'bookmark'

export interface Folder {
  id: string
  user_id: string
  parent_id: string | null
  name: string
  type: FolderType
  position: number
  created_at: string
  updated_at: string
}

export interface FolderTreeNode {
  id: string
  name: string
  type: FolderType
  position: number
  children: FolderTreeNode[]
}

export interface FolderTreeResponse {
  folders: FolderTreeNode[]
}

export interface CreateFolderRequest {
  name: string
  type: FolderType
  parent_id?: string | null
}

export interface UpdateFolderRequest {
  name?: string
}

export interface MoveFolderRequest {
  parent_id: string | null
}

export interface FolderOrderItem {
  id: string
  position: number
}

export interface ReorderFoldersRequest {
  orders: FolderOrderItem[]
}

// M2: Tag types
export interface Tag {
  id: string
  user_id: string
  name: string
  color: string | null
  created_at: string
}

export interface TagWithCounts extends Tag {
  bookmark_count: number
  entry_count: number
}

export interface TagListResponse {
  tags: TagWithCounts[]
}

export interface CreateTagRequest {
  name: string
  color?: string | null
}

export interface UpdateTagRequest {
  name?: string
  color?: string | null
}

export interface BatchTagRequest {
  action: 'add' | 'remove'
  tag_id: string
  target_type: 'bookmark' | 'user_entry'
  target_ids: string[]
}

// M2: Bookmark types
export interface BookmarkFolderSimple {
  id: string
  name: string
}

export interface BookmarkTagSimple {
  id: string
  name: string
  color: string | null
}

export interface Bookmark {
  id: string
  user_id: string
  entry_id: string | null
  url: string | null
  title: string
  excerpt: string | null
  content: string | null // Full article content (HTML) for in-app reading
  source_type?: 'rss' | 'external'
  source_name?: string | null
  search_matches?: { field: string; snippet: string }[]
  already_exists?: boolean
  snapshot_status: 'pending' | 'processing' | 'done' | 'failed'
  folders: BookmarkFolderSimple[]
  tags: BookmarkTagSimple[]
  created_at: string
  updated_at: string
}

export interface BookmarkListResponse {
  items: Bookmark[]
  total: number
  page: number
  per_page: number
  pages: number
}

export interface CreateBookmarkRequest {
  entry_id?: string
  url?: string
  title?: string
  excerpt?: string
  folder_ids?: string[]
  tag_ids?: string[]
}

export interface UpdateBookmarkRequest {
  title?: string
  excerpt?: string
}

// M3: Preference types
export interface ScoreDebugInfo {
  positive_sim: number // Similarity to positive preferences [-1, 1]
  negative_sim: number // Similarity to negative preferences [-1, 1]
  confidence: number // Model confidence [0, 1]
  source_boost: number // Boost from source affinity
  author_boost: number // Boost from author affinity
}

export interface PreferenceStats {
  total_likes: number
  total_dislikes: number
  total_bookmarks: number
}

// API Token types
export type APITokenScope =
  'mcp:read' | 'reader:sync' | 'extension:write' | 'feeds:ingest' | 'feeds:manage'

export interface APIToken {
  id: string
  name: string
  token_prefix: string
  scopes: APITokenScope[]
  scoped_feed_ids: string[] | null
  supports_fever?: boolean
  last_used_at: string | null
  expires_at: string | null
  created_at: string
}

export interface APITokenCreateResponse extends APIToken {
  token: string // Only returned once during creation
}

export interface APITokenListResponse {
  tokens: APIToken[]
}

export interface CreateAPITokenRequest {
  name: string
  expires_in_days?: number | null
  scopes?: APITokenScope[]
  scoped_feed_ids?: string[] | null
}

export interface UpdateAPITokenRequest {
  name?: string
  scopes?: APITokenScope[]
  scoped_feed_ids?: string[] | null
}

export interface BookmarkNote {
  body: string
  revision: number
  updated_at: string | null
}

export type AnnotationColor = 'yellow' | 'green' | 'blue' | 'pink'

/** Positions count Unicode code points in normalized reader text (anchor version 1). */
export interface AnnotationAnchor {
  exact: string
  prefix: string
  suffix: string
  start: number
  end: number
  content_hash: string
  anchor_version: 1
}

export interface BookmarkAnnotation extends AnnotationAnchor {
  id: string
  body: string
  color: AnnotationColor
  revision: number
  created_at: string
  updated_at: string
}
