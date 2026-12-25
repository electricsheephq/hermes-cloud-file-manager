// Download a folder: the gateway packs it into a temporary zip, the host saves that like any single file, and the
// gateway is told to remove it. The job outlives the page, so leaving Cloud Files doesn't lose the Cancel button.
import { atom, host } from '@hermes/plugin-sdk'

import { ApiError, call, type Entry, errorText, type Root, scopeKey } from './api'
import type { SaveFile } from './download'
import { S } from './strings'

/** The gateway stops packing after 240 s; leave room for its answer. */
export const ARCHIVE_TIMEOUT_MS = 270_000

export interface LeftOut {
  refused: number
  links: number
  unreadable: number
}
interface ArchiveResponse {
  ok: boolean
  abs: string
  name: string
  left_out: LeftOut
}

/** The folder being packed right now, or null. */
export const $folderJob = atom<null | { name: string; cancel: () => void }>(null)

const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')

/** `save` was captured with the listing that showed `entry`, so it belongs to the agent the folder is on. */
export async function downloadFolder(entry: Entry, root: Root, save: SaveFile): Promise<void> {
  if ($folderJob.get()) return
  const scope = scopeKey()
  const id = newId()
  let cancelled = false
  // ctx.rest talks to the selected agent: after a switch there is nobody to ask, and the gateway's own timer cleans up.
  const discard = (saved: boolean) =>
    scopeKey() === scope ? call('/archive/discard', { method: 'POST', body: { archive_id: id, saved } }).then(() => {}, () => {}) : Promise.resolve()
  const job = {
    name: entry.name,
    cancel: () => {
      cancelled = true
      if ($folderJob.get() === job) $folderJob.set(null)
      void discard(false)
    }
  }
  $folderJob.set(job)
  let archive: ArchiveResponse
  try {
    archive = await call<ArchiveResponse>('/archive', {
      method: 'POST',
      body: { root: root.id, root_path: root.path, path: entry.rel, archive_id: id },
      timeoutMs: ARCHIVE_TIMEOUT_MS
    })
  } catch (error) {
    if (!cancelled) host.notify({ kind: 'error', message: S.folderFailedToPack(entry.name, reason(error)) })
    return void discard(false) // a lost answer: the zip may exist all the same
  } finally {
    if ($folderJob.get() === job) $folderJob.set(null)
  }
  if (cancelled) return discard(false) // packed before the cancel arrived
  const left = S.folderLeftOut(entry.name, archive.left_out)
  if (left) host.notify({ kind: 'warning', message: left })
  try {
    await save(archive.abs, archive.name)
  } finally {
    await discard(true)
  }
}

function reason(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'archive_too_large') return S.folderTooLarge(Number(error.body?.max_bytes))
    if (error.code === 'archive_too_many') return S.folderTooMany(Number(error.body?.max_items))
  }
  return errorText(error)
}
