// v0.9.0: Download for one selected folder. The gateway packs, the host saves, the gateway cleans up.
import { act, fireEvent, render, screen } from '@testing-library/react'

import { createTestContext, host, resetHost, resetQueryCache, setDownloadCapture } from './sdk-mock'
import { fakeBackend, ROOTS } from './fake-backend'
import { $available, $driveAvailable, bindContext } from '../api'
import { $folderJobs } from '../folder-download'
import { $batch, CloudFilesPage } from '../page'
import { S } from '../strings'

const flush = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) await act(() => new Promise(resolve => setTimeout(resolve, 0)))
}
const NONE = { refused: 0, links: 0, unreadable: 0 }
const packed = (left_out = NONE) => ({ ok: true, abs: '/home/agent/.cfm-1.dir/docs.zip', name: 'docs.zip', size: 9, files: 1, left_out })
const button = () => screen.queryByRole('button', { name: 'Download' })
const cancelButton = () => screen.queryByRole('button', { name: S.cancelFolder('docs') })
let save: ReturnType<typeof vi.fn>

function page(overrides: Parameters<typeof fakeBackend>[0] = {}, folder_download: boolean | null = true) {
  const backend = fakeBackend({ '/roots': () => ({ ...ROOTS, ...(folder_download === null ? {} : { folder_download }) }), '/archive': () => packed(), '/archive/discard': () => ({ ok: true }), ...overrides })
  bindContext(createTestContext({ rest: backend.rest }).ctx as any)
  const sent = (path: string) => backend.calls.filter(c => c.path === path).map(c => c.opts.body)
  return { ...backend, sent, view: render(<CloudFilesPage />) }
}
const select = async (name = 'docs') => fireEvent.click(await screen.findByText(name))

beforeEach(() => {
  resetQueryCache(); resetHost()
  $available.set(true); $driveAvailable.set(null); $batch.set(null); $folderJobs.set({})
  save = vi.fn(async () => undefined)
  setDownloadCapture(() => save as any)
  vi.spyOn(host, 'notify')
})
afterEach(() => { setDownloadCapture(undefined); vi.restoreAllMocks() })

describe('Download a folder', () => {
  it('packs the folder, saves the zip under the folder name, then discards it', async () => {
    const { sent } = page()
    await select()
    fireEvent.click(button()!); await flush()
    const [body] = sent('/archive')
    expect(body).toEqual({ root: 'home', root_path: '/home/agent', path: 'docs', archive_id: expect.stringMatching(/^[0-9a-f]{32}$/) })
    expect(save).toHaveBeenCalledExactlyOnceWith('/home/agent/.cfm-1.dir/docs.zip', 'docs.zip')
    expect(sent('/archive/discard')).toEqual([{ archive_id: body.archive_id, saved: true }])
    expect(host.notify).not.toHaveBeenCalled()
    expect(button()).not.toBeNull()
  })

  it('is hidden without the gateway half, without the host save, and for a link that leads outside', async () => {
    for (const flag of [null, false]) {
      const { view } = page({}, flag)
      await select(); expect(button()).toBeNull()
      view.unmount(); resetQueryCache()
    }
    const link = { name: 'out', rel: 'out', abs: '/home/agent/out', is_dir: true, size: null, mtime: 0, link_outside: true }
    const { view } = page({ '/list': () => ({ ok: true, entries: [link], total: 1, truncated: false }) })
    await select('out'); expect(button()).toBeNull()
    view.unmount(); resetQueryCache()
    setDownloadCapture(undefined)
    page(); await select(); expect(button()).toBeNull()
  })

  it('says what was left out before the save dialog opens', async () => {
    page({ '/archive': () => packed({ refused: 2, links: 1, unreadable: 1 }) })
    save.mockImplementation(async () => { expect(host.notify).toHaveBeenCalledTimes(1) })
    await select()
    fireEvent.click(button()!); await flush()
    expect(save).toHaveBeenCalledTimes(1)
    expect(host.notify).toHaveBeenCalledWith({ kind: 'warning', message:
      "docs.zip is missing 4 items: 2 that Hermes doesn't let anyone download (such as files with keys or passwords), 1 link, 1 that couldn't be read." })
  })

  it('names the zip as it is saved, which differs from a folder with a leading dot', async () => {
    page({ '/archive': () => ({ ...packed({ refused: 1, links: 0, unreadable: 0 }), name: 'config.zip' }) })
    await select()
    fireEvent.click(button()!); await flush()
    expect(host.notify).toHaveBeenCalledWith({ kind: 'warning', message: expect.stringMatching(/^config\.zip is missing 1 item: /) })
  })

  it.each([
    [{ code: 'archive_too_large', max_bytes: 1024 ** 3 }, S.folderTooLarge(1024 ** 3)],
    [{ code: 'archive_too_many', max_items: 20000 }, S.folderTooMany(20000)],
    [{ code: 'no_space' }, "The agent's machine is out of disk space."]
  ])('%o: a plain sentence, no save', async (failure, text) => {
    const { sent } = page({ '/archive': () => ({ ok: false, message: 'x', ...failure }) })
    await select()
    fireEvent.click(button()!); await flush()
    expect(host.notify).toHaveBeenCalledExactlyOnceWith({ kind: 'error', message: S.folderFailedToPack('docs', text) })
    expect(save).not.toHaveBeenCalled()
    expect(sent('/archive/discard')).toHaveLength(1)
  })

  it('a lost answer still discards, since the zip may exist', async () => {
    const { sent } = page({ '/archive': () => { throw new Error('socket closed') } })
    await select()
    fireEvent.click(button()!); await flush()
    expect(sent('/archive/discard')).toEqual([{ archive_id: sent('/archive')[0].archive_id, saved: false }])
  })

  it('Cancel stops the gateway, saves nothing and says nothing, whichever answer comes back', async () => {
    for (const answer of [packed(), { ok: false, code: 'archive_cancelled', message: 'x' }]) {
      let finish!: (value: unknown) => void
      const { sent, view } = page({ '/archive': () => new Promise(resolve => { finish = resolve }) })
      await select()
      fireEvent.click(button()!); await flush()
      expect(button()).toBeNull()
      fireEvent.click(cancelButton()!); await flush()
      expect(sent('/archive/discard')).toEqual([{ archive_id: sent('/archive')[0].archive_id, saved: false }])
      expect(cancelButton()).toBeNull()
      finish(answer); await flush()
      expect(sent('/archive/discard').length).toBe(2)
      expect(save).not.toHaveBeenCalled()
      expect(host.notify).not.toHaveBeenCalled()
      view.unmount(); resetQueryCache()
    }
  })

  it('keeps Cancel after leaving and reopening the page, with nothing selected', async () => {
    const { view } = page({ '/archive': () => new Promise(() => {}) })
    await select()
    fireEvent.click(button()!); await flush()
    view.unmount()
    render(<CloudFilesPage />); await flush()
    expect(cancelButton()).not.toBeNull()
  })

  it('each agent has its own job: Cancel shows only on the agent that packs, and the other one can download', async () => {
    const { calls } = page({ '/archive': () => new Promise(() => {}) })
    await select()
    fireEvent.click(button()!); await flush()
    act(() => host.state.profile.set('other')); await flush()
    expect(cancelButton()).toBeNull()
    await select()
    fireEvent.click(button()!); await flush()
    expect(calls.filter(c => c.path === '/archive').map(c => c.profile)).toEqual(['default', 'other'])
    act(() => host.state.profile.set('default')); await flush()
    fireEvent.click(cancelButton()!); await flush()
    expect(calls.filter(c => c.path === '/archive/discard').map(c => c.profile)).toEqual(['default'])
    expect(Object.keys($folderJobs.get())).toHaveLength(1)
  })

  it('a transport error reads without the IPC wrapper', async () => {
    page({ '/archive': () => { throw new Error("Error invoking remote method 'hermes:api': Error: 504: timed out") } })
    await select()
    fireEvent.click(button()!); await flush()
    expect(host.notify).toHaveBeenCalledExactlyOnceWith({ kind: 'error', message: S.folderFailedToPack('docs', '504: timed out') })
  })

  it('after an agent switch the save still belongs to the first agent, and the other one is asked nothing', async () => {
    let finish!: (value: unknown) => void
    const { calls } = page({ '/archive': () => new Promise(resolve => { finish = resolve }) })
    await select()
    fireEvent.click(button()!); await flush()
    act(() => host.state.profile.set('other'))
    finish(packed()); await flush()
    expect(save).toHaveBeenCalledTimes(1)
    expect(calls.filter(c => c.path === '/archive/discard')).toEqual([])
  })
})
