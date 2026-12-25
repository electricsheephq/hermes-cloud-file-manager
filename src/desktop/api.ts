import { atom, host, type PluginContext, type PluginRestOptions } from '@hermes/plugin-sdk'

import { codeText, knownCode } from './strings'

export interface Entry {
  name: string
  rel: string
  abs: string
  is_dir: boolean
  size: number | null
  mtime: number
  link_outside?: boolean
}

export interface Root {
  id: string
  label: string
  path: string
  notes?: Record<string, string>
}

export interface RootsResponse {
  ok: boolean
  supported?: boolean
  reason?: string
  roots: Root[]
  max_file_bytes: number
  chunk_bytes: number
  highlights?: string[]
  /** The gateway can pack a folder for Download (0.9.0 or newer, and a Hermes whose download rules it can ask). */
  folder_download?: boolean
  code?: string
  message?: string
}

export interface ListResponse {
  ok: boolean
  applied_sort?: 'name' | 'mtime'
  entries: Entry[]
  total: number
  truncated: boolean
}

export interface SearchResponse {
  ok: boolean
  results: Entry[]
  truncated: boolean
  reason?: 'results' | 'time' | 'visits' | null
  visited?: number
  /** Folders the search could not open (no permission, or macOS privacy protection). */
  skipped?: number
}

/** An in-band `{ok:false, code}` answer, raised so queries surface it as an error. */
export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** The whole in-band answer, for codes that carry data (a save conflict's sha256 and text). */
    readonly body?: Record<string, any>
  ) {
    super(message)
  }
}

/** The Cloud Files page route. */
export const PAGE_PATH = '/cloud-files'

let bound: null | PluginContext = null

/** Availability of the selected agent's backend: null until the first probe answers. */
export const $available = atom<boolean | null>(null)
/** Google Drive for the selected agent (probed only while the plugin is available): null until it answers. */
export const $driveAvailable = atom<boolean | null>(null)
/** The newest /available (`cloud`) or /drive/available (`drive`) probe for the selected agent failed in transport,
 *  not with a 404. Only the open picker shows it, with `retry` (one immediate probe); the rest keep the last answer. */
export const $unreachable = atom<null | { probe: 'cloud' | 'drive'; retry: () => void; retrying?: boolean }>(null)

/** Session-only, allowlisted facts; never retain raw errors, paths or response bodies here. */
export interface ScopeInfo {
  sort?: 'name' | 'mtime'
  date?: boolean
  agent?: string
  drive?: 'available' | 'unavailable' | 'unknown'
  folders?: number
  error?: string
}
export const $scopeInfo = atom<Record<string, ScopeInfo>>({})
export const scopeKey = (c = host.state.connectionId.get(), p = host.state.profile.get()) => `${c?.trim() || 'local'}|${p.trim() || 'default'}`
export function remember(scope: string, info: ScopeInfo) {
  if (scope !== scopeKey()) return // A late response must never update another agent's diagnostics/capability.
  $scopeInfo.set({ ...$scopeInfo.get(), [scope]: { ...$scopeInfo.get()[scope], ...info } })
}

export function bindContext(ctx: PluginContext) {
  bound = ctx
}

export function pluginCtx(): PluginContext {
  if (!bound) throw new Error('Cloud Files is not registered')
  return bound
}

export function rest<T>(path: string, opts?: PluginRestOptions): Promise<T> {
  const scope = scopeKey()
  return pluginCtx().rest<T>(path, opts).then(res => {
    const failure = res as { ok?: boolean; code?: unknown } | null
    if (failure?.ok === false) remember(scope, { error: knownCode(typeof failure.code === 'string' ? failure.code : '') })
    return res // Observe in-band failures without changing upload retry/response handling.
  }, error => {
    remember(scope, { error: error instanceof ApiError ? knownCode(error.code) : 'other' })
    throw error
  })
}

/** GET/POST that turns an in-band failure into a thrown ApiError. Only /roots may answer
 *  `unsupported_backend` in-band: the page renders that as its own "can't browse" state. */
export async function call<T extends { ok: boolean }>(path: string, opts?: PluginRestOptions): Promise<T> {
  const scope = scopeKey()
  try {
    const res = await rest<T & { code?: string; message?: string }>(path, opts)
    const rootsUnsupported = path.split('?')[0] === '/roots' && res?.code === 'unsupported_backend'
    if (res && res.ok === false && !rootsUnsupported) throw new ApiError(res.code ?? 'error', codeText(res.code, res.message), res)
    if (path.split('?')[0] === '/roots') remember(scope, { folders: (res as unknown as RootsResponse).roots?.length, ...(res.code ? { error: knownCode(res.code) } : {}) })
    return res
  } catch (error) {
    remember(scope, { error: error instanceof ApiError ? knownCode(error.code) : 'other' })
    throw error
  }
}

/** True when `error` is the backend saying "this plugin route is not mounted here" (a definite 404).
 *  HTTP status reaches the renderer only inside the IPC error text, e.g. "... Error: 404: {...}". */
export function isNotFoundError(error: unknown): boolean {
  return httpStatus(error) === 404
}

/** The HTTP status: an anchored leading `<status>:` first, else the first `Error: <status>:` (the IPC
 *  wrapper always precedes the body). Null when neither is present. Never read from the body. */
export function httpStatus(error: unknown): null | number {
  const text = error instanceof Error ? error.message : String(error)
  const match = /^\s*(\d{3}):/.exec(text) ?? /Error: (\d{3}):/.exec(text)
  return match ? Number(match[1]) : null
}

export const query = (path: string, params: Record<string, number | string>) =>
  `${path}?${new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString()}`

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
