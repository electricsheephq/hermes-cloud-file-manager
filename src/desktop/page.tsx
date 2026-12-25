// The Cloud Files page: header, toolbar, the shared browser, drag-and-drop, new folder, and the upload drawer.
import {
  atom,
  Button,
  Codicon,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  host,
  Input,
  Skeleton,
  useQueryClient,
  useValue
} from '@hermes/plugin-sdk'
import { type ChangeEvent, type CSSProperties, type DragEvent, type FormEvent, type ReactNode, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'

import { $available, $driveAvailable, $scopeInfo, $unreachable, ApiError, call, type Entry, errorText, pluginCtx, rest, type RootsResponse, scopeKey } from './api'
import { Breadcrumbs, type Browser, BrowserSearch, EntryList, LoadError, NoRoots, requestFocus, RootSelect, SortControl, useBrowser, useLiveRefresh, useRoots } from './browser'
import { $reveal, REVEAL_TTL_MS } from './card'
import { $driveJob, DriveImport } from './drive'
import { DriveCrumbs, DriveList, ImportFailures, importStatus, useDriveBrowser, useImport } from './drive-browser'
import { Editor, openDoc, type SetDoc, type Doc, useLeaveGuard, useOpenDoc } from './editor'
import { baseName, humanSize, isOpenable, joinPath, parentPath } from './format'
import { AddToChat, AskAgent, canReference } from './chat'
import { $folderJobs, downloadFolder } from './folder-download'
import { Preview } from './preview'
import { codeText, S } from './strings'
import { type AgentPin, type BatchSnapshot, type Destination, type Limits, summarize, UploadBatch, type UploadInput, type UploadItem } from './upload'
import { collectDropEntries, filesFromInput, walkEntries } from './walk'

const muted: CSSProperties = { color: 'var(--ui-text-tertiary)' }
const pad = '0 20px'
declare const __HCFM_VERSION__: string
const desktopVersion = typeof __HCFM_VERSION__ === 'string' ? __HCFM_VERSION__ : 'unknown'

/** The current upload batch outlives the page, so leaving and coming back keeps the drawer. */
export const $batch = atom<null | UploadBatch>(null)

/** The agent selected right now. Read it synchronously in the event handler that picked the files: a folder
 *  walk is async, and the files belong to the agent they were picked on even if the user switches meanwhile. */
export const currentPin = (): AgentPin => ({ connectionId: host.state.connectionId.get(), profile: host.state.profile.get() })

/** Live dragstart guard: paths have no agent identity, so the listing, selected agent and chat must agree. */
export function dragFromPage(event: DragEvent, [connectionId, profile]: [string, string]): boolean {
  if (canReference([connectionId, profile], S.dragOtherAgent)) return true
  event.preventDefault()
  return false
}

/** Queue files on the batch for `pin`'s agent. A batch for another agent pauses until it is selected again;
 *  it is never re-pinned. `limits` are the current /roots limits. */
export function enqueueUpload(input: UploadInput, dest: Destination, limits: Limits, pin: AgentPin = currentPin()): void {
  if (!input.files.length && !input.dirs?.length) return
  let batch = $batch.get()
  const snap = batch?.getSnapshot()
  const sameAgent = snap?.profile === pin.profile && snap?.connectionId === pin.connectionId
  // A canceled batch may still be settling its last request; it no longer blocks another agent's upload.
  if (snap?.running && !snap.canceled && !sameAgent) {
    host.notify({ kind: 'warning', message: S.busyElsewhere })
    return
  }
  if (!batch || !snap || snap.canceled || !sameAgent) {
    batch = new UploadBatch(limits, { rest, state: host.state }, pin)
    $batch.set(batch)
  }
  batch.add(input, dest, limits)
  void batch.start()
}

export function CloudFilesPage() {
  const available = useValue($available)
  const unreachable = useValue($unreachable)
  const profile = useValue(host.state.profile)
  const connectionId = useValue(host.state.connectionId)
  // The open file lives above the per-agent key: switching agents keeps it on screen behind a banner.
  const [doc, setDoc] = useOpenDoc()
  if (available === null) {
    return (
      <Frame profile={profile}>
        {unreachable?.probe === 'cloud' ? (
          <div style={{ display: 'grid', gap: 8, justifyItems: 'center', padding: 32 }}>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--ui-text-secondary)' }}>{S.unreachable(profile, false)}</p>
            <Button disabled={unreachable.retrying} loading={unreachable.retrying} onClick={unreachable.retry} size="sm" variant="secondary">
              {S.retry}
            </Button>
          </div>
        ) : (
          <div aria-busy="true" style={{ display: 'grid', gap: 6, padding: pad }}>
            {[0, 1, 2].map(i => <Skeleton key={i} style={{ height: 18 }} />)}
          </div>
        )}
      </Frame>
    )
  }
  if (available === false) {
    return (
      <Frame profile={profile}>
        <p style={{ ...muted, fontSize: 13, padding: pad, maxWidth: 560, lineHeight: 1.5 }}>{S.notSetUp(profile)}</p>
      </Frame>
    )
  }
  // Keyed by agent: switching agents resets folder, search and selection.
  return <PageBody doc={doc} key={`${connectionId ?? 'local'}::${profile}`} profile={profile} setDoc={setDoc} />
}

interface DocProps {
  doc: Doc | null
  setDoc: SetDoc
}

function PageBody({ profile, ...open }: { profile: string } & DocProps) {
  const roots = useRoots()
  if (roots.error) {
    return (
      <Frame profile={profile}>
        <LoadError error={roots.error} onRetry={() => void roots.refetch()} />
      </Frame>
    )
  }
  if (!roots.data) {
    return (
      <Frame profile={profile}>
        <div aria-busy="true" style={{ display: 'grid', gap: 6, padding: pad }}>
          {[0, 1, 2].map(i => (
            <Skeleton key={i} style={{ height: 18 }} />
          ))}
        </div>
      </Frame>
    )
  }
  if (roots.data.code === 'no_roots') {
    return (
      <Frame profile={profile}>
        <NoRoots reason={roots.data.reason} />
      </Frame>
    )
  }
  if (roots.data.supported === false || roots.data.code === 'unsupported_backend' || !roots.data.roots?.length) {
    return (
      <Frame profile={profile}>
        <EmptyState description={roots.data.reason ?? codeText(roots.data.code, roots.data.message)} title={S.unsupportedTitle} />
      </Frame>
    )
  }
  return <Files profile={profile} roots={roots.data} {...open} />
}

/** Page chrome: full height, title + agent label, optional header controls, and a drop target. */
function Frame({ children, profile, controls, onDropInput, dropLabel }: {
  children: ReactNode
  profile: string
  controls?: ReactNode
  onDropInput?: (input: Promise<UploadInput>, pin: AgentPin) => void
  dropLabel?: string
}) {
  const info = useValue($scopeInfo)[scopeKey(useValue(host.state.connectionId), profile)]
  const copyDiagnostics = () => {
    const text = [`Cloud Files desktop ${desktopVersion}`, `Agent side: ${info?.agent ?? 'unknown'}`,
      `Google Drive: ${info?.drive ?? 'unknown'}`, `Sort by date: ${info?.date === undefined ? 'unknown' : info.date ? 'supported' : 'not supported'}`,
      `Folders available: ${info?.folders ?? 'unknown'}`, `Last error: ${info?.error ?? 'none'}`].join('\n')
    void pluginCtx().os.writeClipboard(text).then(ok => ok, () => false)
      .then(ok => host.notify(ok ? { kind: 'success', message: S.diagnosticsCopied } : { kind: 'error', message: S.copyFailed }))
  }
  const [over, setOver] = useState(false)
  const depth = useRef(0)
  // preventDefault on dragover AND drop, always: otherwise Electron navigates the window to the file.
  const dragOver = (event: DragEvent) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = onDropInput && event.dataTransfer.types.includes('Files') ? 'copy' : 'none'
  }
  const drop = (event: DragEvent) => {
    event.preventDefault()
    depth.current = 0
    setOver(false)
    if (!onDropInput || !event.dataTransfer.types.includes('Files')) return
    const { entries, files } = collectDropEntries(event.dataTransfer) // synchronous: the list dies after this handler
    onDropInput(entries.length ? walkEntries(entries) : Promise.resolve(filesFromInput(files)), currentPin())
  }
  return (
    <section
      onDragEnter={event => {
        event.preventDefault()
        if (!event.dataTransfer.types.includes('Files')) return
        depth.current += 1
        if (onDropInput) setOver(true)
      }}
      onDragLeave={() => {
        depth.current = Math.max(0, depth.current - 1)
        if (!depth.current) setOver(false)
      }}
      onDragOver={dragOver}
      onDrop={drop}
      style={{ position: 'relative', display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, color: 'var(--ui-text-primary)' }}
    >
      <header style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '18px 20px 10px' }}>
        <h1 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>{S.title}</h1>
        <span style={{ ...muted, fontSize: 12 }}>{profile}</span>
        <span style={{ marginLeft: 'auto', display: 'flex', flexWrap: 'wrap', gap: 6 }}>{controls}<Button onClick={copyDiagnostics} size="sm" variant="text">{S.copyDiagnostics}</Button></span>
      </header>
      {children}
      {over && (
        <div
          style={{
            position: 'absolute',
            inset: 8,
            display: 'grid',
            placeItems: 'center',
            border: '1.5px dashed var(--ui-accent)',
            borderRadius: 8,
            background: 'color-mix(in srgb, var(--ui-accent) 8%, transparent)',
            color: 'var(--ui-text-primary)',
            fontSize: 13,
            fontWeight: 500,
            pointerEvents: 'none'
          }}
        >
          {dropLabel}
        </div>
      )}
    </section>
  )
}

function Files({ profile, roots, doc, setDoc }: { profile: string; roots: RootsResponse } & DocProps) {
  const b = useBrowser(roots, 'page')
  const reveal = useValue($reveal)
  useLiveRefresh()
  const pin: AgentPin = { connectionId: useValue(host.state.connectionId), profile }
  const guard = useLeaveGuard(doc)
  const queryClient = useQueryClient()
  const [newFolder, setNewFolder] = useState(false)
  const filesInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)
  const rootId = b.root?.id ?? ''
  const limits: Limits = { max_file_bytes: roots.max_file_bytes, chunk_bytes: roots.chunk_bytes }
  const here = baseName(b.path) || b.root?.label || ''
  const dest = { root: rootId, rootPath: b.root?.path, folder: b.path }
  // Google Drive is a second source next to the cloud roots, offered only while the agent reports it.
  const driveOn = useValue($driveAvailable) === true
  const [source, setSource] = useState<'cloud' | 'drive'>('cloud')
  const inDrive = driveOn && source === 'drive'
  // When Drive goes away, the page falls back to Cloud for good: Drive coming back later never pulls it away.
  useEffect(() => {
    if (!driveOn) setSource('cloud')
  }, [driveOn])
  const only = b.selected.size === 1 ? [...b.selected.values()][0] : undefined
  const save = only ? b.saveFor(only) : null
  const folderSave = only ? b.folderSaveFor(only) : null
  const packing = useValue($folderJobs)[scopeKey()]
  const openFile = (entry: Entry) => {
    if (!b.root || (doc?.root === b.root.id && doc.path === entry.rel)) return
    const root = b.root
    guard.leave(() => openDoc(entry, root, currentPin(), setDoc))
  }
  // Back to the file's folder when it belongs to this agent and the browser's current root; otherwise the
  // list as it is (root ids like `home` repeat across agents).
  const docHere = () => Boolean(doc && doc.pin.connectionId === currentPin().connectionId && doc.pin.profile === currentPin().profile)
  const closeDoc = () => {
    const folder = doc && docHere() && doc.root === rootId ? parentPath(doc.path) : null
    // The Close button goes away with the editor: focus the file's row once the list is back (if it is listed).
    if (doc && folder !== null) requestFocus(b.focusNext, folder, doc.path)
    setDoc(null)
    if (folder !== null && (folder !== b.path || b.query)) b.navigate(folder)
  }
  const crumbTo = (path: string) =>
    guard.leave(() => {
      const mine = docHere()
      if (mine && doc && doc.root !== rootId) b.switchRoot(doc.root)
      setDoc(null)
      if (mine) b.navigate(path)
    })
  // A root or source change drops the open file, so it asks first.
  const rootSelect: Browser = { ...b, switchRoot: id => guard.leave(() => (setDoc(null), b.switchRoot(id))) }
  const chooseSource = (drive: boolean) => (drive ? guard.leave(() => (setDoc(null), setSource('drive'))) : setSource('cloud'))
  const showDestination = (dest: Destination, pin: AgentPin, want?: string) => {
    const now = currentPin()
    if (now.connectionId !== pin.connectionId || now.profile !== pin.profile) {
      host.notify({ kind: 'warning', message: S.showOtherAgent(pin.profile) })
      return
    }
    guard.leave(() => {
      setDoc(null)
      setSource('cloud')
      // A batch or import still running hasn't refreshed the listing yet: refetch, so the focus waits for the new row.
      void queryClient.invalidateQueries({ queryKey: ['hcfm', pin.connectionId ?? 'local', pin.profile, 'list', dest.root, dest.folder] })
      if (dest.root !== rootId) b.switchRoot(dest.root)
      b.navigate(dest.folder)
      if (want) requestFocus(b.focusNext, dest.folder, want)
    })
  }
  // A chat card asked to show (and maybe preview) a file: take it once, for this agent and this root only.
  useEffect(() => {
    if (!reveal) return
    $reveal.set(null)
    if (Date.now() - reveal.at > REVEAL_TTL_MS) return
    const now = currentPin()
    if (now.connectionId !== reveal.pin.connectionId || now.profile !== reveal.pin.profile) {
      host.notify({ kind: 'warning', message: S.cardOtherAgent(reveal.pin.profile) })
      return
    }
    const root = roots.roots.find(r => r.id === reveal.root && r.path === reveal.rootPath)
    if (!root) {
      host.notify({ kind: 'warning', message: S.cardFolderChanged })
      return
    }
    const { entry } = reveal
    const folder = entry.is_dir ? entry.rel : parentPath(entry.rel)
    guard.leave(() => {
      setDoc(null)
      setSource('cloud')
      void queryClient.invalidateQueries({ queryKey: ['hcfm', now.connectionId ?? 'local', now.profile, 'list', root.id, folder] })
      if (root.id !== rootId) b.switchRoot(root.id)
      b.navigate(folder)
      if (!entry.is_dir) requestFocus(b.focusNext, folder, entry.rel)
      if (reveal.preview && !entry.is_dir) openDoc(entry, root, now, setDoc)
    })
  }, [reveal])
  const showImports = () => {
    const snap = $driveJob.get()?.getSnapshot()
    if (snap) showDestination(snap.dest, snap.pin)
  }
  const showUpload = (item: UploadItem, snap: BatchSnapshot) => {
    const folder = parentPath(item.path)
    showDestination({ root: item.root, folder }, snap, joinPath(folder, item.savedAs ?? baseName(item.path)))
  }

  const fromInput = (input: HTMLInputElement | null) => {
    if (!input?.files) return
    enqueueUpload(filesFromInput(input.files), dest, limits, currentPin())
    input.value = ''
  }

  const copyPaths = () => {
    const text = [...b.selected.keys()].join('\n')
    void pluginCtx()
      .os.writeClipboard(text)
      .then(ok => ok, () => false)
      .then(ok => host.notify(ok ? { kind: 'success', message: S.copied(b.selected.size) } : { kind: 'error', message: S.copyFailed }))
  }

  return (
    <Frame
      controls={<RootSelect b={rootSelect} drive={driveOn ? { active: inDrive, choose: chooseSource } : undefined} />}
      dropLabel={S.dropTo(here)}
      onDropInput={
        // No uploads while a file is open: the folder tools are hidden, and the shown folder is the file's.
        inDrive || doc
          ? undefined
          : (pending, pin) =>
              void pending.then(
                input => enqueueUpload(input, dest, limits, pin),
                error => host.notify({ kind: 'error', message: errorText(error) })
              )
      }
      profile={profile}
    >
      {inDrive ? (
        <DrivePane dest={dest} label={joinPath(b.root?.label ?? '', b.path)} />
      ) : (
        <>
          {/* While a file is open only the breadcrumbs stay; the folder tools come back when it closes. */}
          <div style={toolbar}>
            {doc ? (
              <Breadcrumbs b={b} folder={parentPath(doc.path)} leaf={doc.name} onNavigate={crumbTo} rootLabel={doc.rootLabel} />
            ) : (
              <>
                <Breadcrumbs b={b} />
                <BrowserSearch b={b} />
                <SortControl b={b} />
                <ToolButton icon="new-folder" label={S.newFolder} onClick={() => setNewFolder(true)} />
                <ToolButton icon="cloud-upload" label={S.uploadFiles} onClick={() => filesInput.current?.click()} />
                <ToolButton icon="file-directory-create" label={S.uploadFolder} onClick={() => folderInput.current?.click()} />
                <ToolButton disabled={!b.selected.size} icon="copy" label={S.copyPath} onClick={copyPaths} />
                <AddToChat disabled={![...b.selected.values()].some(e => !e.link_outside)} entries={b.picked} pin={pin} />
                <AskAgent disabled={![...b.selected.values()].some(e => !e.link_outside)} entries={b.picked} pin={pin} selectionSize={() => b.selected.size} />
                {only && save && <ToolButton icon="cloud-download" label={S.download} onClick={() => void save(only.abs, only.name)} />}
                {packing ? (
                  <ToolButton icon="close" label={S.cancelFolder(packing.name)} onClick={packing.cancel} />
                ) : (
                  only && folderSave && b.root && <ToolButton icon="cloud-download" label={S.download} onClick={() => void downloadFolder(only, b.root!, folderSave)} />
                )}
                {only && isOpenable(only) && <ToolButton icon="go-to-file" label={S.open} onClick={() => openFile(only)} />}
              </>
            )}
            <input hidden multiple onChange={event => fromInput(event.currentTarget)} ref={filesInput} type="file" />
            <input
              hidden
              multiple
              onChange={event => fromInput(event.currentTarget)}
              ref={folderInput}
              type="file"
              {...{ webkitdirectory: '' }}
            />
          </div>
          {!doc && <div style={{ ...muted, fontSize: 11, padding: '4px 20px', textAlign: 'right' }}>{S.maxPerFile(roots.max_file_bytes)}</div>}
          {doc?.preview ? (
            <Preview doc={doc} onClose={closeDoc} setDoc={setDoc} />
          ) : doc ? (
            <Editor doc={doc} leave={guard.leave} onClose={closeDoc} setDoc={setDoc} />
          ) : (
            <EntryList b={b} dragOut={dragFromPage} onOpenFile={openFile} />
          )}
        </>
      )}
      <ImportStatus onSettled={() => void queryClient.invalidateQueries({ queryKey: ['hcfm'] })} onShow={showImports} />
      {guard.dialog}
      <UploadDrawer roots={roots} onShow={showUpload} onSettled={() => void queryClient.invalidateQueries({ queryKey: ['hcfm'] })} />
      <NewFolderDialog
        b={b}
        onCreated={() => void queryClient.invalidateQueries({ queryKey: ['hcfm'] })}
        onOpenChange={setNewFolder}
        open={newFolder}
      />
    </Frame>
  )
}

const toolbar: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '0 20px 8px', borderBottom: '1px solid var(--ui-stroke-tertiary)' }

/** Drive mode: import into the Cloud folder left on screen before switching sources. */
function DrivePane({ dest, label }: { dest: Destination; label: string }) {
  const d = useDriveBrowser()
  const job = useImport(useValue($driveJob))
  const start = () => {
    // Pinned now: the requests go to this agent only, even if the user switches while it runs.
    const next = new DriveImport([...d.selected.values()], dest.root, currentPin(), { rest, state: host.state }, dest.folder, dest.rootPath)
    $driveJob.set(next)
    d.clear()
    void next.start()
  }
  return (
    <>
      <div style={toolbar}>
        <DriveCrumbs d={d} />
        <BrowserSearch b={d} label={S.searchDrive} />
        <span style={{ ...muted, fontSize: 11 }}>{S.importHint(label)}</span>
        <ToolButton
          disabled={!d.selected.size || Boolean(job?.running)}
          icon="cloud-download"
          label={d.selected.size ? S.importCount(d.selected.size) : S.importToCloud}
          onClick={start}
        />
      </div>
      <DriveList d={d} />
    </>
  )
}

/** The page's Drive import: progress, failures, and Show. Another agent's running import says to switch back. */
function ImportStatus({ onShow, onSettled }: { onShow: () => void; onSettled: () => void }) {
  const job = useValue($driveJob)
  const snap = useImport(job)
  const profile = useValue(host.state.profile)
  const connectionId = useValue(host.state.connectionId)
  const wasRunning = useRef(false)
  useEffect(() => {
    if (wasRunning.current && !snap?.running) onSettled()
    wasRunning.current = Boolean(snap?.running)
  }, [snap?.running, onSettled])

  if (!snap) return null
  const here = snap.pin.profile === profile && snap.pin.connectionId === connectionId
  if (!here && !snap.running) return null
  return (
    <div aria-label={S.importToCloud} role="region" style={{ borderTop: '1px solid var(--ui-stroke-tertiary)', padding: '8px 20px', display: 'grid', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
        <span aria-live="polite" role="status" style={{ flex: 1, minWidth: 0 }}>
          {importStatus(snap)}
        </span>
        {!snap.running && snap.imported.length > 0 && (
          <Button onClick={onShow} size="sm" variant="text">
            {S.show}
          </Button>
        )}
        {snap.running ? (
          <Button disabled={snap.canceled} onClick={() => job?.cancel()} size="sm" variant="text">
            {S.cancel}
          </Button>
        ) : (
          <Button onClick={() => $driveJob.set(null)} size="sm" variant="text">
            {S.clear}
          </Button>
        )}
      </div>
      <ImportFailures failures={snap.failures} />
    </div>
  )
}

function ToolButton({ icon, label, onClick, disabled }: { icon: string; label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <Button disabled={disabled} onClick={onClick} size="sm" variant="ghost">
      <Codicon name={icon} size="0.875rem" />
      {label}
    </Button>
  )
}

function NewFolderDialog({ b, open, onOpenChange, onCreated }: {
  b: Browser
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated: () => void
}) {
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const errorId = useId()
  useEffect(() => {
    if (open) {
      setName('')
      setError('')
    }
  }, [open])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) return setError(S.nameRequired)
    if (trimmed.includes('/')) return setError(S.nameNoSlash)
    setBusy(true)
    try {
      await call('/mkdir', { method: 'POST', body: { root: b.root?.id, root_path: b.root?.path, path: joinPath(b.path, trimmed) } })
      onOpenChange(false)
      onCreated()
      host.notify({ kind: 'success', message: S.folderCreated(trimmed) })
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : errorText(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent style={{ maxWidth: 380 }}>
        <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
          <DialogHeader>
            <DialogTitle>{S.newFolder}</DialogTitle>
          </DialogHeader>
          <Input
            aria-describedby={error ? errorId : undefined}
            aria-invalid={Boolean(error)}
            aria-label={S.folderName}
            autoFocus
            onChange={(event: ChangeEvent<HTMLInputElement>) => setName(event.target.value)}
            placeholder={S.folderName}
            value={name}
          />
          {error && (
            <div id={errorId} role="alert" style={{ color: 'var(--ui-red)', fontSize: 12 }}>
              {error}
            </div>
          )}
          <DialogFooter>
            <Button onClick={() => onOpenChange(false)} type="button" variant="text">
              {S.cancel}
            </Button>
            <Button loading={busy} type="submit">
              {S.create}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const EMPTY: BatchSnapshot = { profile: '', connectionId: null, items: [], running: false, paused: false, canceled: false }
const noop = () => () => undefined

function useBatch(batch: null | UploadBatch): BatchSnapshot {
  return useSyncExternalStore(batch?.subscribe ?? noop, batch?.getSnapshot ?? (() => EMPTY), batch?.getSnapshot ?? (() => EMPTY))
}

/** Thin progress line: muted track, accent fill. Shown only while something is uploading. */
function Bar({ value, label, style }: { value: number; label: string; style?: CSSProperties }) {
  const pct = Math.round(Math.min(100, Math.max(0, value * 100)))
  return (
    <div
      aria-label={label}
      aria-valuemax={100}
      aria-valuemin={0}
      aria-valuenow={pct}
      role="progressbar"
      style={{ height: 2, borderRadius: 2, background: 'var(--ui-stroke-tertiary)', overflow: 'hidden', ...style }}
    >
      <div style={{ height: '100%', width: `${pct}%`, background: 'var(--ui-accent)', transition: 'width 150ms' }} />
    </div>
  )
}

function UploadDrawer({ roots, onSettled, onShow }: { roots: RootsResponse; onSettled: () => void; onShow: (item: UploadItem, snap: BatchSnapshot) => void }) {
  const batch = useValue($batch)
  const snap = useBatch(batch)
  const profile = useValue(host.state.profile)
  const connectionId = useValue(host.state.connectionId)
  const here = snap.profile === profile && snap.connectionId === connectionId
  const [collapsed, setCollapsed] = useState(false)
  const wasRunning = useRef(false)
  useEffect(() => {
    if (wasRunning.current && !snap.running) onSettled()
    wasRunning.current = snap.running
  }, [snap.running, onSettled])

  if (!batch || !snap.items.length) return null
  const sum = summarize(snap)
  const completed = snap.items.filter(item => item.status === 'done')
  // The folder each item was uploaded to, as captured when the batch started (settings may have changed since).
  const rootPathOf = (item: UploadItem) => item.rootPath ?? roots.roots.find(root => root.id === item.root)?.path
  const knownRoots = completed.every(item => rootPathOf(item)?.startsWith('/'))
  const references = () => {
    const entries = new Map<string, Pick<Entry, 'abs' | 'is_dir'>>()
    for (const item of completed) {
      const rootPath = rootPathOf(item)!
      const top = item.topLevel ?? item.path
      const is_dir = Boolean(item.isDir || top !== item.path)
      const rel = is_dir ? top : joinPath(parentPath(item.path), item.savedAs ?? baseName(item.path))
      const abs = `/${joinPath(rootPath, rel)}`
      entries.set(abs, { abs, is_dir })
    }
    return [...entries.values()]
  }
  const headline = snap.canceled
    ? S.canceled
    : snap.paused
      ? S.paused(snap.profile)
      : snap.running
        ? S.uploading(Math.min(sum.total, sum.settled + 1), sum.total, humanSize(sum.sent), humanSize(sum.size))
        : S.uploaded(sum.done, sum.total, sum.failed)

  return (
    <div aria-label={S.uploads} role="region" style={{ borderTop: '1px solid var(--ui-stroke-tertiary)', padding: '8px 20px', display: 'grid', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
        <Button aria-label={collapsed ? S.expand : S.collapse} onClick={() => setCollapsed(!collapsed)} size="icon-xs" variant="ghost">
          <Codicon name={collapsed ? 'chevron-up' : 'chevron-down'} size="0.875rem" />
        </Button>
        <span aria-live="polite" role="status" style={{ flex: 1, minWidth: 0 }}>
          {headline}
        </span>
        {here && !snap.running && sum.settled === sum.total && sum.done > 0 && knownRoots && (
          <AddToChat entries={references} pin={{ connectionId: snap.connectionId, profile: snap.profile }} />
        )}
        {snap.running ? (
          <Button onClick={() => batch.cancel()} size="sm" variant="text">
            {S.cancel}
          </Button>
        ) : (
          <Button onClick={() => $batch.set(null)} size="sm" variant="text">
            {S.clear}
          </Button>
        )}
      </div>
      {snap.running && <Bar label={S.uploadProgress} value={sum.size ? sum.sent / sum.size : sum.total ? sum.settled / sum.total : 0} />}
      {!collapsed && (
        <div style={{ maxHeight: 180, overflowY: 'auto', display: 'grid', gap: 4 }}>
          {snap.items.map(item => (
            <UploadRow item={item} key={item.id} onRetry={() => batch.retry(item.id)} onShow={here ? () => onShow(item, snap) : undefined} />
          ))}
        </div>
      )}
    </div>
  )
}

function statusText(item: UploadItem): string {
  if (item.status === 'queued') return S.queued
  if (item.status === 'uploading') return `${item.size ? Math.floor((item.sent / item.size) * 100) : 0}%`
  if (item.status === 'canceled') return S.canceledItem
  if (item.status === 'failed') return S.failed(item.error ?? '')
  return item.savedAs ? S.savedAs(item.savedAs) : S.done
}

function UploadRow({ item, onRetry, onShow }: { item: UploadItem; onRetry: () => void; onShow?: () => void }) {
  return (
    <div data-upload={item.path} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: '2px 8px', alignItems: 'center', fontSize: 11 }}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.path}</span>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: item.status === 'failed' ? 'var(--ui-red)' : 'var(--ui-text-tertiary)' }}>
        {statusText(item)}
        {item.status === 'done' && onShow && <Button onClick={onShow} size="micro" variant="textStrong">{S.show}</Button>}
        {item.status === 'failed' && item.retryable !== false && (
          <Button onClick={onRetry} size="micro" variant="textStrong">
            {S.retry}
          </Button>
        )}
      </span>
      {item.status === 'uploading' && (
        <Bar label={S.uploadProgressOf(item.path)} style={{ gridColumn: '1 / -1', marginTop: 3 }} value={item.size ? item.sent / item.size : 0} />
      )}
    </div>
  )
}
