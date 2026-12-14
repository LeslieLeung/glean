/**
 * API response type definitions.
 *
 * These types define the structure of API responses
 * for consistent handling across the application.
 */

import type { User, Subscription, EntryWithState, VirtualFeedIngestConfig } from './models'

/** Authentication token response */
export interface TokenResponse {
  access_token: string
  refresh_token: string
  token_type: string
}

/** Authentication response (login/register) */
export interface AuthResponse {
  user: User
  tokens: TokenResponse
}

/** Generic paginated response wrapper */
export interface PaginatedResponse<T> {
  items: T[]
  total: number
  page: number
  per_page: number
  total_pages: number
}

/** API error response */
export interface ApiError {
  detail: string
  code?: string
}

/** Health check response */
export interface HealthCheckResponse {
  status: string
  version?: string
}

/** Login request */
export interface LoginRequest {
  email: string
  password: string
}

/** Register request */
export interface RegisterRequest {
  email: string
  password: string
  name: string
}

/** Change an existing local password */
export interface ChangePasswordRequest {
  current_password: string
  new_password: string
}

/** Refresh token request */
export interface RefreshTokenRequest {
  refresh_token: string
}

/** Discover feed request */
export interface DiscoverFeedRequest {
  url: string
  folder_id?: string | null
}

/** Create virtual feed request */
export interface CreateVirtualFeedRequest {
  title: string
  description?: string | null
  icon_url?: string | null
  site_url?: string | null
  language?: string | null
  folder_id?: string | null
  ingest_config?: VirtualFeedIngestConfig | null
}

/** Update virtual feed request */
export interface UpdateVirtualFeedRequest {
  title?: string
  description?: string | null
  icon_url?: string | null
  site_url?: string | null
  language?: string | null
  auto_read_ads?: boolean
  ingest_config?: VirtualFeedIngestConfig | null
}

export interface ArticleFetchOptions {
  force_fulltext: boolean
  css_selector: string | null
  headless: boolean
  request_origin: string | null
}

export interface ArticleFetchRules extends ArticleFetchOptions {
  has_headers: boolean
  has_cookie: boolean
}

export interface ArticleFetchRuleUpdate extends ArticleFetchOptions {
  headers?: Record<string, string> | null
  cookie?: string | null
}

/** Update subscription request */
export interface UpdateSubscriptionRequest {
  custom_title?: string | null
  folder_id?: string | null
  article_fetch_rules?: ArticleFetchRuleUpdate
  auto_read_ads?: boolean
}

export interface BatchSubscriptionAutomationRequest {
  subscription_ids: string[]
  auto_read_ads: boolean
}

/** Update entry state request */
export interface UpdateEntryStateRequest {
  is_read?: boolean
  is_liked?: boolean | null // null to clear like/dislike
  read_later?: boolean
}

/** Entry list response */
export type EntryListResponse = PaginatedResponse<EntryWithState> & {
  next_cursor?: string | null
}

/** Subscription list response (paginated) */
export interface SubscriptionListResponse {
  items: Subscription[]
  total: number
  page: number
  per_page: number
  total_pages: number
}

/** Subscription sync response (all subscriptions with ETag) */
export interface SubscriptionSyncResponse {
  items: Subscription[]
  etag: string
}

/** Subscription list params */
export interface SubscriptionListParams {
  page?: number
  per_page?: number
  folder_id?: string | null
  search?: string
  failed_only?: boolean
  include_descendants?: boolean
}

/** OPML import response */
export interface OPMLImportResponse {
  success: number
  failed: number
  total: number
  folders_created: number
  failures?: OPMLImportFailure[]
}

export interface OPMLImportFailure {
  url: string
  title: string
  folder_path: string[]
  reason: string
}

export interface ValidateFeedResponse {
  url: string
  title: string
  existing_subscription_id: string | null
  existing_folder_id?: string | null
}

export interface FeedRefreshResponse {
  status: 'idle' | 'queued' | 'in_progress' | 'success' | 'error' | 'unknown'
  job_id: string
  feed_id: string
  new_entries?: number | null
  finished_at?: string | null
  message?: string | null
}

/** Batch delete subscriptions request */
export interface BatchDeleteSubscriptionsRequest {
  subscription_ids: string[]
}

/** Batch delete subscriptions response */
export interface BatchDeleteSubscriptionsResponse {
  deleted_count: number
  failed_count: number
}
