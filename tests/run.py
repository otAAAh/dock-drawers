#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
"""End-to-end tests for Dock Drawers.

Every test runs in its own headless GNOME Shell with a private home directory and
D-Bus session, and drives the dock with a virtual mouse and keyboard. The running
desktop session is not touched.

Usage: tests/run.py [test name ...]
"""

import ast
import configparser
import json
import os
import subprocess
import sys
import tempfile
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
UUID = "dock-drawers@otaaah.github.io"
DOCK_UUID = "ubuntu-dock@ubuntu.com"
PARALLEL = 3
SESSION_TIMEOUT = 60

HELPERS = """
const Clutter = imports.gi.Clutter;
const now = () => imports.gi.GLib.get_monotonic_time();
const ext = () => Main.extensionManager.lookup('%s').stateObj;
const icons = () => Main.overview.dash.getAppIcons();
const icon = id => icons().find(i => i.app.get_id() === `${id}.desktop`);
const menu = id => icon(id)?._menu;
const tile = (id, name) => menu(id)._dockGroupTiles.find(t => t.dockGroupMember.name === name);
const find = (actor, name) => actor.accessible_name === name
    ? actor : actor.get_children().map(c => find(c, name)).find(a => a);
const button = (id, name) => find(menu(id).actor, name);
""" % UUID


class Shell:
    def __init__(self, home: Path):
        self.home = home
        self.apps = home / "data/applications"

    def eval(self, expression: str):
        """Evaluate a JavaScript expression in the shell and return its value."""
        code = f"(() => {{ {HELPERS} return JSON.stringify([{expression}][0] ?? null); }})()"
        out = subprocess.run(
            ["gdbus", "call", "--session", "--dest", "org.gnome.Shell",
             "--object-path", "/org/gnome/Shell",
             "--method", "org.gnome.Shell.Eval", code],
            capture_output=True, text=True, check=True).stdout.strip()
        ok, _, value = out[1:-1].partition(", ")
        value = ast.literal_eval(value)
        if ok != "true":
            raise RuntimeError(f"{expression}: {value}")
        # The shell serializes the returned JSON string once more.
        return json.loads(json.loads(value))

    def wait(self, expression: str, expected=True, timeout: float = 5):
        deadline = time.monotonic() + timeout
        while True:
            try:
                value = self.eval(expression)
            except (RuntimeError, subprocess.CalledProcessError) as error:
                value = error
            if value == expected:
                return
            if time.monotonic() > deadline:
                raise AssertionError(f"{expression}\n  expected {expected!r}\n  got      {value!r}")
            time.sleep(0.1)

    def move(self, actor: str, x: float = 0.5, y: float = 0.5):
        self.eval(f"""(() => {{
            const actor = {actor};
            const [left, top] = actor.get_transformed_position();
            const [width, height] = actor.get_transformed_size();
            global._pointer.notify_absolute_motion(
                now(), left + width * {x}, top + height * {y});
        }})()""")
        time.sleep(0.12)

    def move_away(self):
        self.eval("global._pointer.notify_absolute_motion(now(), 1100, 700)")

    def press(self, button: int = 1):
        self.eval(f"global._pointer.notify_button(now(), {button}, 1)")
        time.sleep(0.08)

    def release(self, button: int = 1):
        self.eval(f"global._pointer.notify_button(now(), {button}, 0)")
        time.sleep(0.08)

    def click(self, actor: str, button: int = 1):
        self.move(actor)
        self.press(button)
        self.release(button)

    def drag(self, source: str, target: str):
        self.move(source)
        self.press()
        self.move(source, y=0.8)
        # Tiles make room while dragging, so the drop position is fixed beforehand.
        x, y = self.eval(f"""(() => {{
            const [left, top] = {target}.get_transformed_position();
            const [width, height] = {target}.get_transformed_size();
            return [left + width / 2, top + height / 2];
        }})()""")
        self.move(source, y=0.95)
        for offset in (-3, 0):
            self.eval(f"global._pointer.notify_absolute_motion(now(), {x}, {y + offset})")
            time.sleep(0.12)
        self.release()

    def type(self, text: str):
        for char in text:
            for state in (1, 0):
                self.eval(f"global._keyboard.notify_keyval(now(), {ord(char)}, {state})")

    def open_by_hover(self, group: str):
        self.move_away()
        time.sleep(0.5)
        self.move(f"icon('{group}')")
        self.wait(f"menu('{group}')?.isOpen")
        time.sleep(0.4)  # opening animation

    def edit(self, group: str):
        self.open_by_hover(group)
        self.click(f"button('{group}', 'Edit Group')")
        self.wait(f"!!menu('{group}')._dockGroupEntry")
        time.sleep(0.4)

    def members(self, group: str) -> list[str]:
        """Names of the members as stored in the launcher file."""
        parser = configparser.ConfigParser(interpolation=None)
        parser.optionxform = str
        parser.read(self.apps / f"{group}.desktop")
        actions = [a for a in parser["Desktop Entry"]["Actions"].split(";") if a]
        return [parser[f"Desktop Action {a}"]["Name"] for a in actions]

    def wait_members(self, group: str, expected: list[str]):
        deadline = time.monotonic() + 3
        while self.members(group) != expected:
            assert time.monotonic() < deadline, f"{self.members(group)} != {expected}"
            time.sleep(0.1)


# ---- tests ------------------------------------------------------------------

def test_hover_popup(s: Shell):
    """Hovering opens the popup without grabbing input, leaving closes it."""
    s.open_by_hover("group-small")
    s.wait("Main.modalCount", 0)
    s.move("tile('group-small', 'Beta')")
    time.sleep(0.7)
    s.wait("menu('group-small').isOpen")
    s.move_away()
    s.wait("menu('group-small').isOpen", False)


def test_right_click_shows_full_menu(s: Shell):
    s.click("icon('group-small')", button=3)
    s.wait("menu('group-small')?.isOpen")
    s.wait("menu('group-small')._getMenuItems()"
           ".filter(i => (i.actor ?? i).visible).length > 1")


def test_windows_stay_attached(s: Shell):
    """A running member has no icon of its own and is only started once."""
    s.open_by_hover("group-small")
    s.click("tile('group-small', 'Alpha')")
    s.wait("icon('group-small').windowsCount", 1, timeout=10)
    s.wait("icons().some(i => i.app.get_id() === 'test.alpha.desktop')", False)
    s.wait("icon('group-small').icon.icon._cells.map("
           "c => c.has_style_class_name('dock-group-cell-active'))", [True, False])

    s.open_by_hover("group-small")
    s.click("tile('group-small', 'Beta')")
    s.wait("icon('group-small').windowsCount", 2, timeout=10)
    s.wait("global.display.focus_window?.title", "test.beta")

    s.open_by_hover("group-small")
    s.click("tile('group-small', 'Alpha')")
    s.wait("global.display.focus_window?.title", "test.alpha")
    s.wait("icon('group-small').windowsCount", 2)


def test_drag_into_group(s: Shell):
    s.drag("icon('test.gamma')", "icon('group-small')")
    s.wait_members("group-small", ["Alpha", "Beta", "Gamma"])
    s.wait("!!icon('test.gamma')", False)


def test_reorder_and_drag_out(s: Shell):
    s.open_by_hover("group-small")
    s.drag("tile('group-small', 'Beta')", "tile('group-small', 'Alpha')")
    s.wait_members("group-small", ["Beta", "Alpha"])
    # The shell reloads changed launchers after some seconds. A second change in
    # the same popup must not duplicate members.
    time.sleep(6)
    s.drag("tile('group-small', 'Alpha')", "tile('group-small', 'Beta')")
    s.wait_members("group-small", ["Alpha", "Beta"])
    s.drag("tile('group-small', 'Beta')", "icon('test.gamma')")
    s.wait_members("group-small", ["Alpha"])
    s.wait("!!icon('test.beta')")


def test_rename_and_remove(s: Shell):
    s.edit("group-small")
    s.eval("menu('group-small')._dockGroupEntry.clutter_text.set_selection(0, -1)")
    s.type("Tools")
    s.click("button('group-small', 'Remove Beta')")
    s.wait_members("group-small", ["Alpha"])
    s.click("button('group-small', 'Done')")
    s.wait("menu('group-small').isOpen", False)
    assert "\nName=Tools\n" in (s.apps / "group-small.desktop").read_text()


def test_delete_group(s: Shell):
    """Deleting a group pins its apps again."""
    s.edit("group-small")
    s.click("button('group-small', 'Delete Group')")
    s.wait("['group-small', 'test.alpha', 'test.beta'].map(id => !!icon(id))",
           [False, True, True])
    assert not (s.apps / "group-small.desktop").exists()


def test_add_group(s: Shell):
    """A right click on a free spot of the dock creates an empty group."""
    s.eval("global._pointer.notify_absolute_motion(now(), 33, 600)")
    time.sleep(0.2)
    s.press(3)
    s.release(3)
    s.wait("ext()._dockMenu?.isOpen")
    time.sleep(0.4)
    s.click("ext()._dockMenu._getMenuItems()[0]")
    new = "icons().find(i => i.app.get_name() === 'New Group')"
    s.wait(f"!!{new}?._menu?._dockGroupEntry", timeout=15)
    s.eval(f"{new}._menu.close()")
    time.sleep(0.5)
    s.drag("icon('test.gamma')", new)
    s.wait(f"ext()._groups.get({new}.app).map(m => m.name)", ["Gamma"])


def test_double_size_icon(s: Shell):
    """Groups with more than four apps get an icon of double size."""
    s.wait("icon('group-large').height > 1.5 * icon('group-small').height")
    s.wait("icon('group-large').width === icon('group-small').width")


def test_disable_restores_dock(s: Shell):
    s.open_by_hover("group-small")
    s.eval(f"Main.extensionManager.disableExtension('{UUID}')")
    s.wait("icon('group-large').height === icon('group-small').height")
    s.wait("Main.modalCount", 0)
    s.eval(f"Main.extensionManager.enableExtension('{UUID}')")
    s.wait("icon('group-large').height > icon('group-small').height")


def test_disable_while_editing(s: Shell):
    """Disabling closes an open editor, and everything works after enabling again."""
    s.edit("group-small")
    s.eval(f"Main.extensionManager.disableExtension('{UUID}')")
    s.wait("Main.modalCount", 0)
    s.wait("menu('group-small')?.isOpen ?? false", False)
    s.eval(f"Main.extensionManager.enableExtension('{UUID}')")
    s.wait("icon('group-large').height > icon('group-small').height")
    s.edit("group-small")


TESTS = {name[5:]: func for name, func in list(globals().items()) if name.startswith("test_")}


# ---- session ----------------------------------------------------------------

def launcher(name: str, command: str, actions: list[tuple[str, str]] = ()) -> str:
    lines = ["[Desktop Entry]", "Type=Application", f"Name={name}", f"Exec={command}",
             "Icon=application-x-executable"]
    if actions:
        lines.append("Actions=" + "".join(f"{label.lower()};" for label, _ in actions))
    for label, app in actions:
        lines += ["", f"[Desktop Action {label.lower()}]", f"Name={label}",
                  f"Exec=gtk-launch {app}"]
    return "\n".join(lines) + "\n"


def prepare(home: Path):
    for name in ("run", "config", "cache", "state", "Desktop"):
        (home / name).mkdir(mode=0o700)
    target = home / "data/gnome-shell/extensions" / UUID
    target.parent.mkdir(parents=True)
    target.symlink_to(ROOT / "src")
    apps = home / "data/applications"
    apps.mkdir()
    names = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Eta", "Theta"]
    for name in names:
        app_id = f"test.{name.lower()}"
        (apps / f"{app_id}.desktop").write_text(
            launcher(name, f"gjs -m {ROOT}/tests/window.js {app_id}"))

    def group(file: str, title: str, members: list[str]):
        (apps / file).write_text(launcher(
            title, "true", [(name, f"test.{name.lower()}") for name in members]))

    group("group-small.desktop", "Small", names[:2])
    group("group-large.desktop", "Large", names[3:])


def run_session(name: str) -> int:
    """Runs inside dbus-run-session."""
    home = Path(os.environ["HOME"])

    def gsettings(schema: str, key: str, value):
        subprocess.run(["gsettings", "set", schema, key, str(value)], check=True)

    gsettings("org.gnome.shell", "enabled-extensions", [DOCK_UUID, UUID])
    gsettings("org.gnome.shell", "welcome-dialog-last-shown-version", "99")
    gsettings("org.gnome.shell", "favorite-apps",
              ["test.gamma.desktop", "group-small.desktop", "group-large.desktop"])
    log = home / "shell.log"
    with log.open("w") as out:
        shell = subprocess.Popen(
            ["gnome-shell", "--headless", "--unsafe-mode", "--wayland", "--no-x11",
             "--virtual-monitor", "1280x800"], stdout=out, stderr=out)
    try:
        s = Shell(home)
        s.wait("!Main.layoutManager._startingUp && !!icon('group-large')", timeout=20)
        s.eval("""(() => {
            const seat = Clutter.get_default_backend().get_default_seat();
            const {POINTER_DEVICE, KEYBOARD_DEVICE} = Clutter.InputDeviceType;
            global._pointer = seat.create_virtual_device(POINTER_DEVICE);
            global._keyboard = seat.create_virtual_device(KEYBOARD_DEVICE);
            Main.overview.hide();
        })()""")
        s.wait("Main.overview.visible", False)
        s.move_away()
        time.sleep(0.5)
        TESTS[name](s)
    except Exception:
        (home / "failure").write_text(traceback.format_exc())
        return 1
    finally:
        shell.terminate()
        shell.wait(10)
    # The message of an error precedes the stack trace that names the extension.
    lines = log.read_text().splitlines()
    first = next((i for i, line in enumerate(lines) if UUID in line), None)
    if first is None:
        return 0
    (home / "failure").write_text(
        "error in the shell log:\n" + "\n".join(lines[max(0, first - 6):first + 6]))
    return 1


def run_test(name: str) -> tuple[str, bool, str, float]:
    start = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="dock-drawers-", ignore_cleanup_errors=True) as tmp:
        home = Path(tmp)
        prepare(home)
        env = {k: v for k, v in os.environ.items() if k not in ("DISPLAY", "WAYLAND_DISPLAY")}
        env |= {
            "HOME": tmp, "XDG_RUNTIME_DIR": f"{tmp}/run", "XDG_CONFIG_HOME": f"{tmp}/config",
            "XDG_DATA_HOME": f"{tmp}/data", "XDG_CACHE_HOME": f"{tmp}/cache",
            "XDG_STATE_HOME": f"{tmp}/state", "XDG_CURRENT_DESKTOP": "ubuntu:GNOME",
            "GNOME_SHELL_SESSION_MODE": "ubuntu", "LANGUAGE": "en",
        }
        try:
            result = subprocess.run(
                ["dbus-run-session", sys.executable, __file__, "--session", name],
                env=env, capture_output=True, text=True, timeout=SESSION_TIMEOUT)
            failure = home / "failure"
            ok = result.returncode == 0
            output = failure.read_text() if failure.exists() else result.stderr
        except subprocess.TimeoutExpired:
            ok, output = False, f"timeout after {SESSION_TIMEOUT} s"
    return name, ok, output, time.monotonic() - start


def main() -> int:
    if sys.argv[1:2] == ["--session"]:
        return run_session(sys.argv[2])
    names = sys.argv[1:] or list(TESTS)
    if unknown := set(names) - set(TESTS):
        sys.exit(f"unknown tests: {', '.join(unknown)}\navailable: {', '.join(TESTS)}")
    failed = 0
    with ThreadPoolExecutor(PARALLEL) as pool:
        for name, ok, output, seconds in pool.map(run_test, names):
            print(f"{'ok  ' if ok else 'FAIL'} {name} ({seconds:.0f} s)", flush=True)
            if not ok:
                failed += 1
                print("    " + "\n    ".join(output.strip().splitlines()[-15:]))
    print(f"{len(names) - failed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
