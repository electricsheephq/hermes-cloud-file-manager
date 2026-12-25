"""Folder download: what goes into the zip, what stays out, and that no temporary file is left behind."""

import os
import stat
import textwrap
import time
import types
import zipfile
from pathlib import Path

import pytest

from conftest import error, get, post

ID = "a" * 32
OTHER = "b" * 32

pytestmark = pytest.mark.skipif(os.open not in os.supports_dir_fd, reason="folder download needs descriptor walks")


def hermes_rules():
    """Hermes' module with its single-file download rules. Skips only on a Hermes that doesn't have them: there folder
    download is off by design. On any other Hermes a missing folder download has to fail the test."""
    files = pytest.importorskip("hermes_cli.web_routers.files")
    if not hasattr(files, "_hosted_fs_read_guard"):
        pytest.skip("this Hermes has no hosted download guard")
    return files


@pytest.fixture
def allow(api, monkeypatch):
    """Hermes' own download rules, replaced: regular files pass unless their name is in ``refused``."""
    refused = set()

    def check(path, again=False):
        info = os.stat(path)
        return None if path.name in refused or not stat.S_ISREG(info.st_mode) else info
    monkeypatch.setattr(api, "_host_download", lambda: check)
    return refused


@pytest.fixture(autouse=True)
def no_timers_left(api):
    yield
    for archive_id in list(api._ARCHIVES):
        api._archive_drop(archive_id)
    assert api._ARCHIVE_SLOT.acquire(blocking=False), "the slot must be free after every request"
    api._ARCHIVE_SLOT.release()


def tree(root, spec):
    for rel, content in spec.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.mkdir() if content is None else path.write_bytes(content)


def pack(client, path="docs", archive_id=ID, **extra):
    return post(client, "archive", root="r0", path=path, archive_id=archive_id, **extra)


def names(body):
    with zipfile.ZipFile(body["abs"]) as archive:
        assert archive.testzip() is None
        return sorted(archive.namelist())


def temps(root):
    # os.walk skips a folder that the timer removes in the middle of the walk; rglob raises.
    return [Path(base) / name for base, dirs, files in os.walk(root) for name in dirs + files if name.startswith(".cfm-")]


def test_packs_files_subfolders_and_empty_folders(client, fs, allow):
    root, _ = fs
    tree(root, {"docs/a.txt": b"alpha", "docs/sub/b.bin": bytes(range(256)) * 9000, "docs/empty": None, "other.txt": b"no"})
    os.utime(root / "docs/a.txt", (1_700_000_000, 1_700_000_000))
    body = pack(client)
    assert body["ok"] and body["name"] == "docs.zip" and body["files"] == 2
    assert body["left_out"] == {"refused": 0, "links": 0, "unreadable": 0}
    assert names(body) == ["docs/", "docs/a.txt", "docs/empty/", "docs/sub/", "docs/sub/b.bin"]
    with zipfile.ZipFile(body["abs"]) as archive:
        assert archive.read("docs/a.txt") == b"alpha"
        assert archive.read("docs/sub/b.bin") == bytes(range(256)) * 9000
        assert archive.getinfo("docs/a.txt").date_time == tuple(
            v - v % 2 if n == 5 else v for n, v in enumerate(time.localtime(1_700_000_000)[:6]))
    assert stat.S_IMODE(os.stat(body["abs"]).st_mode) == 0o600
    assert body["size"] == os.path.getsize(body["abs"])
    # The temporary zip is never listed.
    assert [e["name"] for e in get(client, "list", root="r0")["entries"]] == ["docs", "other.txt"]


def test_what_hermes_refuses_stays_out_and_is_counted(client, fs, allow):
    tree(fs[0], {"docs/a.txt": b"a", "docs/.env": b"KEY=1", "docs/deep/auth.json": b"{}"})
    allow.update({".env", "auth.json"})
    body = pack(client)
    assert names(body) == ["docs/", "docs/a.txt", "docs/deep/"]
    assert body["left_out"]["refused"] == 2
    assert b"KEY=1" not in open(body["abs"], "rb").read()


def test_links_are_never_followed(client, fs, allow, tmp_path):
    root, _ = fs
    outside = tmp_path / "outside"
    tree(outside, {"secret.txt": b"secret", "dir/deep.txt": b"deep"})
    tree(root, {"docs/a.txt": b"a", "inside.txt": b"in"})
    (root / "docs/file-out").symlink_to(outside / "secret.txt")
    (root / "docs/dir-out").symlink_to(outside / "dir")
    (root / "docs/file-in").symlink_to(root / "inside.txt")
    (root / "docs/loop").symlink_to(root / "docs")
    body = pack(client)
    assert names(body) == ["docs/", "docs/a.txt"]
    assert body["left_out"]["links"] == 4


@pytest.mark.parametrize("path, code", [
    ("", "bad_path"), (".", "bad_path"), ("..", "bad_path"), ("../outside", "bad_path"), ("/etc", "bad_path"),
    ("missing", "not_a_dir"), ("a.txt", "not_a_dir"), ("link-out", "outside_root"), ("link-in", "archive_link"),
    ("link-out/dir", "outside_root")])
def test_refused_folders(client, fs, allow, tmp_path, path, code):
    root, _ = fs
    tree(tmp_path / "outside", {"dir/x": b"x"})
    tree(root, {"a.txt": b"a", "docs/a": b"a"})
    (root / "link-out").symlink_to(tmp_path / "outside")
    (root / "link-in").symlink_to(root / "docs")
    error(pack(client, path), code)
    assert temps(root) == []


def test_a_hermes_home_inside_the_folder_stays_out(api, client, fs, allow, monkeypatch):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a", "docs/home/config.txt": b"private"})
    monkeypatch.setattr(api, "_hermes_homes", lambda: {root / "docs/home"})
    body = pack(client)
    assert names(body) == ["docs/", "docs/a.txt"]
    assert body["left_out"]["refused"] == 1
    error(pack(client, "docs/home", OTHER), "protected")


def test_a_folder_swapped_for_a_link_after_the_scan_cannot_lead_out(api, client, fs, allow, monkeypatch, tmp_path):
    root, _ = fs
    outside = tmp_path / "outside"
    tree(outside, {"b.txt": b"secret"})
    tree(root, {"docs/a.txt": b"a", "docs/sub/b.txt": b"fine"})
    write = api._archive_write

    def swapped(*args):
        (root / "docs/sub").rename(root / "docs/moved")
        (root / "docs/sub").symlink_to(outside)
        return write(*args)
    monkeypatch.setattr(api, "_archive_write", swapped)
    body = pack(client)
    assert names(body) == ["docs/", "docs/a.txt", "docs/sub/"]
    assert body["left_out"]["unreadable"] == 1
    assert body["files"] == 1


def test_a_file_swapped_after_the_scan_is_left_out(api, client, fs, allow, monkeypatch, tmp_path):
    root, _ = fs
    tree(tmp_path / "outside", {"secret.txt": b"secret"})
    tree(root, {"docs/a.txt": b"a", "docs/b.txt": b"b", "docs/c.txt": b"c"})
    write = api._archive_write

    def swapped(*args):
        (root / "docs/a.txt").unlink()
        (root / "docs/a.txt").symlink_to(tmp_path / "outside/secret.txt")
        (tmp_path / "new").write_bytes(b"another file")
        os.replace(tmp_path / "new", root / "docs/b.txt")
        return write(*args)
    monkeypatch.setattr(api, "_archive_write", swapped)
    body = pack(client)
    assert names(body) == ["docs/", "docs/c.txt"]
    assert body["left_out"]["unreadable"] == 2


def test_the_selected_folder_swapped_while_opening_is_refused(api, client, fs, allow, monkeypatch, tmp_path):
    root, _ = fs
    tree(tmp_path / "outside", {"docs/secret.txt": b"secret"})
    tree(root, {"box/docs/a.txt": b"a"})
    real = api.os.open

    def opening(path, flags, *args, **kwargs):
        if str(path) == str(root / "box/docs") and "dir_fd" not in kwargs:
            (root / "box").rename(root / "kept")
            (root / "box").symlink_to(tmp_path / "outside")
        return real(path, flags, *args, **kwargs)
    monkeypatch.setattr(api.os, "open", opening)
    error(pack(client, "box/docs"), "outside_root")
    assert temps(root) == [] and temps(tmp_path / "outside") == []


def test_unsafe_names_and_special_files_are_left_out(client, fs, allow):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a", "docs/..\\..\\evil.txt": b"x", "docs/line\nbreak": b"x"})
    os.mkfifo(root / "docs/pipe")
    body = pack(client)
    assert names(body) == ["docs/", "docs/a.txt"]
    assert body["left_out"]["unreadable"] == 3


def test_too_large_and_too_many_are_refused_before_anything_is_written(api, client, fs, allow, monkeypatch):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a" * 60, "docs/b.txt": b"b" * 60})
    monkeypatch.setattr(api, "_archive_write", lambda *a: pytest.fail("must not start writing"))
    monkeypatch.setattr(api, "ARCHIVE_MAX_BYTES", 100)
    body = pack(client)
    error(body, "archive_too_large")
    assert body["max_bytes"] == 100
    monkeypatch.setattr(api, "ARCHIVE_MAX_BYTES", 1000)
    monkeypatch.setattr(api, "ARCHIVE_MAX_ITEMS", 1)
    body = pack(client)
    error(body, "archive_too_many")
    assert body["max_items"] == 1
    monkeypatch.setattr(api, "ARCHIVE_MAX_ITEMS", 10)
    monkeypatch.setattr(api.shutil, "disk_usage", lambda path: type("U", (), {"free": 100})())
    error(pack(client), "archive_no_space")
    assert temps(root) == []


def test_files_that_grow_past_the_limit_stop_the_write(api, client, fs, allow, monkeypatch):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a" * 60})
    write = api._archive_write

    def grown(*args):
        (root / "docs/a.txt").write_bytes(b"a" * 200)
        return write(*args)
    monkeypatch.setattr(api, "_archive_write", grown)
    monkeypatch.setattr(api, "ARCHIVE_MAX_BYTES", 100)
    error(pack(client), "archive_too_large")
    assert temps(root) == []


def test_nothing_downloadable_is_said_so_but_an_empty_folder_packs(client, fs, allow):
    tree(fs[0], {"docs/.env": b"x", "empty": None})
    allow.add(".env")
    body = pack(client)
    error(body, "archive_empty")
    assert body["left_out"]["refused"] == 1
    assert names(pack(client, "empty")) == ["empty/"]


@pytest.mark.parametrize("failure, code", [(OSError(28, "full"), "no_space"), (OSError(5, "io"), "io_error")])
def test_a_failed_write_leaves_nothing_behind(api, client, fs, allow, monkeypatch, failure, code):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a"})
    write = api._archive_write

    def failing(*args):
        write(*args)
        assert len(temps(root)) == 1
        raise failure
    monkeypatch.setattr(api, "_archive_write", failing)
    error(pack(client), code)
    assert temps(root) == [] and api._ARCHIVES == {}


def test_cancel_while_packing_leaves_nothing_behind(api, client, fs, allow, monkeypatch):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a", "docs/b.txt": b"b"})
    write = api._archive_write

    def cancelled(*args):
        assert api.archive_discard(api.ArchiveDiscard(archive_id=ID)) == {"ok": True}
        return write(*args)
    monkeypatch.setattr(api, "_archive_write", cancelled)
    error(pack(client), "archive_cancelled")
    assert temps(root) == [] and api._ARCHIVES == {}


def test_timeout_leaves_nothing_behind(api, client, fs, allow, monkeypatch):
    tree(fs[0], {"docs/a.txt": b"a"})
    monkeypatch.setattr(api, "ARCHIVE_SECONDS", -1.0)
    error(pack(client), "archive_timeout")
    assert temps(fs[0]) == []


def test_discard_removes_a_finished_archive_and_unknown_ids_do_nothing(api, client, fs, allow):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a"})
    body = pack(client)
    assert post(client, "archive/discard", archive_id=OTHER) == {"ok": True}
    assert os.path.exists(body["abs"])
    assert post(client, "archive/discard", archive_id=ID) == {"ok": True}
    assert temps(root) == [] and api._ARCHIVES == {}
    assert post(client, "archive/discard", archive_id=ID) == {"ok": True}


def test_a_failed_request_never_removes_a_file_it_did_not_create(api, client, fs, allow, monkeypatch):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a"})
    (root / f".cfm-{ID}.dir").mkdir()
    (root / f".cfm-{ID}.dir/theirs").write_bytes(b"x")
    error(pack(client), "io_error")
    monkeypatch.setattr(api, "ARCHIVE_MAX_ITEMS", 0)
    error(pack(client), "archive_too_many")
    assert (root / f".cfm-{ID}.dir/theirs").exists()


def test_the_parent_swapped_during_the_scan_gets_no_file(api, client, fs, allow, monkeypatch, tmp_path):
    root, _ = fs
    outside = tmp_path / "outside"
    tree(outside, {"docs/x": b"x"})
    tree(root, {"box/docs/a.txt": b"a"})
    scan = api._archive_scan

    def swapped(*args):
        plan = scan(*args)
        (root / "box").rename(root / "kept")
        (root / "box").symlink_to(outside)
        return plan
    monkeypatch.setattr(api, "_archive_scan", swapped)
    error(pack(client, "box/docs"), "outside_root")
    assert temps(root) == [] and temps(outside) == []


def test_a_protected_folder_moved_in_while_opening_stays_out(api, client, fs, allow, monkeypatch):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a", "docs/sub/b.txt": b"b", "home/notes.txt": b"private"})
    monkeypatch.setattr(api, "_hermes_homes", lambda: {root / "home"})
    opened = api._open_folder

    def moved(base, parts):
        if parts == ("sub",) and (root / "home").exists():
            (root / "docs/sub").rename(root / "old")
            (root / "home").rename(root / "docs/sub")
        return opened(base, parts)
    monkeypatch.setattr(api, "_open_folder", moved)
    body = pack(client)
    assert names(body) == ["docs/", "docs/a.txt"] and body["left_out"]["refused"] == 1


def test_hidden_files_of_the_home_stay_out_under_a_second_mount(api, client, fs, allow, monkeypatch):
    root, _ = fs
    tree(root, {"docs/mnt/.history": b"private", "docs/mnt/a.txt": b"a", "docs/.keep": b"k"})
    monkeypatch.setattr(api, "_home_root", lambda r: True)
    identity = api._identity
    monkeypatch.setattr(api, "_identity", lambda p: identity(root / "docs/mnt" if p == root else p))
    body = pack(client)
    assert names(body) == ["docs/", "docs/.keep", "docs/mnt/", "docs/mnt/a.txt"]
    assert body["left_out"]["refused"] == 1


@pytest.mark.parametrize("name", ["C:", "c:x", "a\nb", "a\\b"])
def test_a_folder_name_unsafe_in_a_zip_is_refused(client, fs, allow, name):
    tree(fs[0], {f"{name}/a.txt": b"a", "Q3:Q4/a.txt": b"a"})
    error(pack(client, name), "bad_path")
    assert names(pack(client, "Q3:Q4", OTHER)) == ["Q3:Q4/", "Q3:Q4/a.txt"]


@pytest.mark.parametrize("folder, zipped", [
    ("docs", "docs.zip"), (".env", "env.zip"), ("...", "folder.zip"), ("é" * 120, "é" * 100 + ".zip"), ("v1.2", "v1.2.zip")])
def test_the_zip_is_named_after_the_folder(client, fs, allow, folder, zipped):
    tree(fs[0], {f"{folder}/a.txt": b"a"})
    body = pack(client, folder)
    assert body["name"] == zipped == os.path.basename(body["abs"])
    assert stat.S_IMODE(os.stat(os.path.dirname(body["abs"])).st_mode) == 0o700


def test_a_place_hermes_serves_nothing_from_is_said_before_packing(api, client, fs, monkeypatch):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a"})
    monkeypatch.setattr(api, "_host_download",
                        lambda: lambda path, again=False: None if path.suffix == ".zip" else os.stat(path))
    monkeypatch.setattr(api, "_archive_write", lambda *a: pytest.fail("must not pack"))
    error(pack(client), "archive_unsupported")
    assert temps(root) == []


def test_a_database_that_comes_into_use_after_the_scan_stays_out(api, client, fs, monkeypatch):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a", "docs/b.db": b"b"})
    monkeypatch.setattr(api, "_host_download",
                        lambda: lambda path, again=False: None if again and path.name == "b.db" else os.stat(path))
    body = pack(client)
    assert names(body) == ["docs/", "docs/a.txt"] and body["left_out"]["refused"] == 1


def test_spare_disk_space_and_the_sweep(api, client, fs, allow, monkeypatch):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a"})
    stale = root / f".cfm-{OTHER}.dir"
    stale.mkdir()
    os.utime(stale, (0, 0))
    free = api.ARCHIVE_SPARE_BYTES
    monkeypatch.setattr(api.shutil, "disk_usage", lambda path: type("U", (), {"free": free})())
    error(pack(client), "archive_no_space")
    assert stale.exists()
    free += 1
    assert pack(client)["ok"] and not stale.exists()


def test_without_a_timer_thread_nothing_stays(api, client, fs, allow, monkeypatch):
    tree(fs[0], {"docs/a.txt": b"a"})

    class NoThread:
        def __init__(self, *args): pass
        def start(self): raise RuntimeError("can't start new thread")
        def cancel(self): pass
    monkeypatch.setattr(api, "Timer", NoThread)
    error(pack(client), "archive_busy")
    assert temps(fs[0]) == [] and api._ARCHIVES == {}


@pytest.mark.parametrize("saved", [True, False])
def test_an_archive_goes_away_by_itself(api, client, fs, allow, monkeypatch, saved):
    root, _ = fs
    tree(root, {"docs/a.txt": b"a"})
    monkeypatch.setattr(api, "ARCHIVE_SAVED_SECONDS" if saved else "ARCHIVE_KEEP_SECONDS", 0.05)
    pack(client)
    if saved:
        assert len(temps(root)) == 1
        post(client, "archive/discard", archive_id=ID, saved=True)
    for _ in range(100):
        if not temps(root):
            break
        time.sleep(0.05)
    assert temps(root) == [] and api._ARCHIVES == {}


def test_a_cancel_in_the_moment_packing_ends_removes_the_zip(api, client, fs, allow, monkeypatch):
    tree(fs[0], {"docs/a.txt": b"a"})
    later = api._archive_later

    def cancelled_just_before(archive_id, seconds):
        assert post(client, "archive/discard", archive_id=ID)["ok"]
        later(archive_id, seconds)
    monkeypatch.setattr(api, "_archive_later", cancelled_just_before)
    error(pack(client), "archive_cancelled")
    assert temps(fs[0]) == [] and api._ARCHIVES == {}
    monkeypatch.setattr(api, "_archive_later", later)
    assert pack(client)["ok"]


def test_a_used_id_is_refused_and_the_first_archive_stays(client, fs, allow):
    tree(fs[0], {"docs/a.txt": b"a"})
    body = pack(client)
    error(pack(client), "bad_archive_id")
    assert os.path.exists(body["abs"])
    for bad in ("", "A" * 32, "../" + "a" * 29, "a" * 31):
        error(pack(client, archive_id=bad), "bad_archive_id")


def test_one_at_a_time(api, client, fs, allow):
    tree(fs[0], {"docs/a.txt": b"a"})
    with api._ARCHIVE_SLOT:
        error(pack(client), "archive_busy")
    assert pack(client)["ok"]


def test_root_change_is_refused(client, fs, allow):
    tree(fs[0], {"docs/a.txt": b"a"})
    error(pack(client, root_path="/somewhere/else"), "root_changed")


def test_a_file_with_a_nonsense_date_still_packs(client, fs, allow):
    tree(fs[0], {"docs/old.txt": b"a"})
    os.utime(fs[0] / "docs/old.txt", (0, 0))
    assert "docs/old.txt" in names(pack(client))


def test_without_hermes_rules_there_is_no_folder_download(api, client, fs, monkeypatch):
    tree(fs[0], {"docs/a.txt": b"a"})
    monkeypatch.setattr(api, "_host_download", lambda: None)
    assert get(client, "roots")["folder_download"] is False
    error(pack(client), "archive_unsupported")
    monkeypatch.setattr(api, "_host_download", lambda: (lambda path, again=False: None))
    assert get(client, "roots")["folder_download"] is True


def test_the_separate_plugin_process_has_no_folder_download(api, monkeypatch):
    isolation = pytest.importorskip("hermes_cli.plugin_isolation")
    hermes_rules()
    assert api._host_download() is not None
    monkeypatch.setenv(isolation.HOST_PROCESS_ENV, "1")
    assert api._host_download() is None


def test_the_zip_holds_exactly_what_hermes_serves_one_by_one(api, client, fs, monkeypatch):
    """Against the installed Hermes: every file is asked for through its real download route as well."""
    files = hermes_rules()
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(files.router)
    hermes = TestClient(app)
    root, _ = fs
    tree(root, {f"docs/{name}": b"content" for name in (
        "a.txt", ".gitignore", "idle.db", ".env", ".env.local", ".ENV", "auth.json", "config.yaml", ".npmrc",
        ".ssh/id_rsa", ".aws/credentials", "mcp-tokens/server.json", "deep/er/auth.json", "deep/er/notes.md")})
    served = {p.relative_to(root).as_posix() for p in (root / "docs").rglob("*") if p.is_file()
              and hermes.get("/api/fs/download", params={"path": str(p)}).status_code == 200}
    everything = {p.relative_to(root).as_posix() for p in (root / "docs").rglob("*") if p.is_file()}
    assert {"docs/a.txt", "docs/deep/er/notes.md"} <= served  # the route answers at all
    assert not served & {"docs/.env", "docs/auth.json", "docs/config.yaml", "docs/deep/er/auth.json"}
    assert get(client, "roots")["folder_download"] is True
    body = pack(client)
    assert {n for n in names(body) if not n.endswith("/")} == served
    assert body["left_out"] == {"refused": len(everything - served), "links": 0, "unreadable": 0}
    # Hermes also serves the finished archive itself, where it lies.
    answer = hermes.get("/api/fs/download", params={"path": body["abs"]})
    assert answer.status_code == 200 and len(answer.content) == body["size"]
    # Desktop and the browser offer the save under the name in this header, not under the suggested one.
    assert 'filename="docs.zip"' in answer.headers["content-disposition"]

    def in_use(path):
        if path.name == "idle.db":
            raise files.HTTPException(status_code=409, detail="in use")
    monkeypatch.setattr(files, "_refuse_live_database", in_use)
    assert "docs/idle.db" not in names(pack(client, archive_id=OTHER))


def test_a_save_that_gets_no_timer_keeps_the_first_one(api, client, fs, allow, monkeypatch):
    tree(fs[0], {"docs/a.txt": b"a"})
    body = pack(client)
    first = api._ARCHIVES[body["archive_id"]]["timer"]

    class NoThread:
        def __init__(self, *args): pass
        def start(self): raise RuntimeError("can't start new thread")
    monkeypatch.setattr(api, "Timer", NoThread)
    assert post(client, "archive/discard", archive_id=body["archive_id"], saved=True)["ok"]
    assert api._ARCHIVES[body["archive_id"]]["timer"] is first and first.is_alive()
    first.function(*first.args)
    first.cancel()
    assert temps(fs[0]) == []


def test_the_second_check_still_refuses_a_database_in_use(api, fs, monkeypatch):
    files = hermes_rules()
    tree(fs[0], {"b.db": b"b"})
    path = fs[0] / "b.db"
    assert api._host_download()(path, again=True)

    def live(*args, **kwargs):
        raise files.HTTPException(status_code=409, detail="in use")
    monkeypatch.setattr(files, "_refuse_live_database", live)
    assert api._host_download()(path, again=True) is None


def test_a_hosted_boundary_keeps_files_out(api, client, fs, monkeypatch):
    files = hermes_rules()
    root, _ = fs
    tree(root, {"docs/a.txt": b"a", "docs/b.txt": b"b"})

    def guard(path, request=None):
        if path.name == "b.txt":
            raise files.HTTPException(status_code=403, detail="outside")
    monkeypatch.setattr(files, "_hosted_fs_read_guard", guard)
    body = pack(client)
    assert names(body) == ["docs/", "docs/a.txt"] and body["left_out"]["refused"] == 1


def test_an_older_hermes_without_the_rules_has_no_folder_download(client, fs, monkeypatch):
    files = pytest.importorskip("hermes_cli.web_routers.files")
    monkeypatch.delattr(files, "_hosted_fs_read_guard", raising=False)
    tree(fs[0], {"docs/a.txt": b"a"})
    assert get(client, "roots")["folder_download"] is False
    error(pack(client), "archive_unsupported")


def test_the_protected_places_are_looked_up_once_for_each_pack(api, client, fs, monkeypatch):
    files = hermes_rules()
    if not hasattr(files, "_local_stores"):
        pytest.skip("this Hermes looks its protected places up differently")
    root, _ = fs
    tree(root, {f"docs/{i}.txt": b"a" for i in range(30)} | {"docs/keys/id": b"k", "docs/.env": b"k"})
    original, calls = files._local_stores, []

    def counted():
        calls.append(1)
        found, dirs, homes = original()
        return found, [*dirs, os.path.realpath(root / "docs/keys")], homes
    monkeypatch.setattr(files, "_local_stores", counted)
    before = dict(vars(files))
    body = pack(client)
    assert len(calls) == 1
    assert sorted(names(body)) == sorted(["docs/", "docs/keys/", *(f"docs/{i}.txt" for i in range(30))])
    assert body["left_out"]["refused"] == 2
    assert dict(vars(files)) == before  # Hermes' own module is as it was
    assert pack(client, archive_id=OTHER)["ok"] and len(calls) == 2  # the next pack looks again


def test_a_hermes_built_differently_gets_the_full_check(api):
    class Files:
        @staticmethod
        def _fs_regular_file(path): return path
    assert api._with_known_stores(Files) is Files._fs_regular_file


def stand_in(source):
    module = types.ModuleType("stand_in")
    exec(textwrap.dedent(source), vars(module))
    return module


def test_the_remembered_places_still_refuse(api):
    """The same on every Hermes version: a stand-in module built like Hermes' own."""
    files = stand_in("""
        looked = []
        def _local_stores(): looked.append(1); return {"/keys/id"}
        def _is_local_sensitive_path(path, stores=None): return path in (stores if stores is not None else _local_stores())
        def _fs_regular_file(path):
            if _is_local_sensitive_path(path): raise PermissionError(path)
            return path
    """)
    regular, before = api._with_known_stores(files), dict(vars(files))
    assert [regular("/a"), regular("/b")] == ["/a", "/b"]
    for _ in range(2):
        with pytest.raises(PermissionError):
            regular("/keys/id")
    assert files.looked == [1] and regular is not files._fs_regular_file and dict(vars(files)) == before


def test_a_function_wrapped_by_another_module_gets_the_full_check(api):
    wrapper = stand_in("""
        def wrap(function):
            def inner(*args, **kwargs): return function(*args, **kwargs)
            return inner
    """)
    files = stand_in("""
        def _local_stores(): return set()
        def _is_local_sensitive_path(path): return False
        def _fs_regular_file(path): return path
    """)
    files._fs_regular_file = wrapper.wrap(files._fs_regular_file)
    assert api._with_known_stores(files) is files._fs_regular_file
