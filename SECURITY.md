# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub's
[private vulnerability reporting](https://github.com/electricsheephq/hermes-cloud-file-manager/security/advisories/new)
for this repository. Do not open a public issue. We aim to acknowledge reports within three working days, to
share a decision or fix plan within 14 days, and to ship a fix or mitigation for confirmed issues as quickly as we can.

Please include the plugin version, your Hermes and Hermes Desktop versions, how the agent's gateway is reached
(local, remote with a token, remote with sign-in), and the smallest set of steps that shows the problem.

## What this plugin promises

- It never lists, reads, creates or writes anything inside the agent's Hermes home (settings, API keys,
  sessions), even when that folder sits inside a folder the plugin shows.
  - The one exception: a folder *inside* a Hermes home that the agent is set up to work in is shown as the root,
    with everything else in that home still refused. That folder is any of:
    - one set in `roots`;
    - the agent's `terminal.cwd`;
    - the `workspace/` folder used when the working folder would otherwise be the Hermes home itself (the usual
      Docker layout).

    The Hermes home itself is never shown as a root.
- It never browses into, uploads through or writes through a symlink that leads outside the configured
  folders, and never touches paths outside them otherwise.
  - A listing may show such a link as not openable, with the link's own size and date. The plugin never opens
    its target or shows the target's size or date; it only checks where the link points (the target's path and
    identity, to keep the Hermes home out).
  - A folder symlink that stays inside the shown folders works like the folder it points to. The editor refuses
    final file symlinks for both reads and saves.
  - The file an upload finally writes is never a symlink, and a name taken by a symlink is refused rather than
    written through.
- Uploads and Drive imports never overwrite, rename or delete an existing file. Two reserved name patterns are
  the plugin's own temporary names: `.cfm-<32 lowercase hex>.part` (an upload or editor save in progress) and
  `.cfm-<32 lowercase hex>.dir` (a Drive import or a folder download in progress):
  - a file is never stored under either name, and Cloud Files never creates a folder with either name;
  - regular files with exactly the `.part` name that are older than 24 hours are removed from a folder when a new
    upload or Drive import starts there, or a folder right inside it is downloaded (this cleanup runs at most once an
    hour per folder);
  - a `.dir` folder is removed when its import finishes or fails, or its folder download is over. One left behind by a
    gateway crash or a failed cleanup stays hidden until it is older than 24 hours; then the same cleanup removes it,
    with its contents. Only real folders with exactly that name are removed, never a link or a file with that name.
- Uploads never overwrite. Only Save in the editor overwrites, only the file you opened, and only if it has not
  changed since you opened it. Editor reads and saves accept only regular `.md`, `.markdown` and `.txt` files up
  to 1 MiB. Read-only previews (`GET /file/preview`) accept regular image, PDF and code/data files by extension:
  the first 1 MiB of text, and images and PDFs up to 10 MiB, with the same path, link and Hermes-home rules.
  Previews have no list of sensitive file names: any previewable file in a shown folder can be read, which is the
  same access the agent itself has. Files with more than one hard link are refused by both: another name could
  alias a protected Hermes-home file.
- A folder download packs one folder into a `.zip` in such a temporary folder, which only the gateway's user can read:
  - each file goes in only if Hermes itself would serve it as a single download, so files it refuses (credential files, a
    database in use) stay out. One exception: the places that hold keys and tokens are looked up once, when a download
    starts, so a place that begins to hold them while it runs is noticed from the next download on. Where the plugin
    can't ask Hermes for those rules, there is no folder download at all: on Windows gateways, on a Hermes without them,
    and with `plugins.isolation: host`;
  - links are never followed, not even inside the shown folders, and every folder and file is opened relative to the
    one above it, so a folder swapped for a link while packing leads nowhere;
  - the Hermes home stays out, as everywhere else;
  - like a single download, and unlike previews and the editor, it includes files with more than one hard link;
  - nothing is written before the whole folder has been checked against the limits (1 GB, 20,000 items, free disk space).
    The `.zip` is removed on failure or cancel, about two minutes after the save, and otherwise after 30 minutes. If that
    fails (the gateway stopped, the parent folder was moved, the file system refused), it stays until the 24-hour
    cleanup above runs in the folder it is in.
- Accepted race: a writer outside this process (for example the agent) that changes the file between the save's
  current-content hash check and `os.replace` is overwritten. The window is the duration of one local write.
  Saves within this gateway run one at a time; that does not coordinate with external writers.
- Files with more than one hard link and files that are mount points (for example a Docker bind mount of a single
  file) are refused by the editor. A bind mount within the same filesystem cannot be told apart from a normal
  file and is not detected.
- A save replaces the file with a new one: its permission bits are kept, but its owner becomes the gateway user and
  file-specific ACLs or extended attributes are not carried over. Agent working files normally belong to the
  gateway user already, so this matters only for files someone else created there.
- Google Drive access is read-only and goes through the agent's own `google-workspace` skill. The plugin never
  reads the agent's Google token. It runs only that skill's sign-in check (and only when the Google libraries are
  already installed, so the check never installs anything) and its Drive search, get and download commands.
- It adds no authentication of its own: access is exactly the gateway's existing dashboard authentication.

A way to break any of these is a vulnerability we want to hear about.

## Out of scope

- Someone who already has a shell on the gateway machine (including the agent itself) racing the plugin
  mid-request: swapping folders for symlinks, or deleting and replacing a file name the plugin has just reserved
  for an upload. That person can already read and write the agent's files directly.
- Anyone who can use the agent seeing the agent's files. That is the intended access model.
