# Dock Drawers

[![CI](https://github.com/otAAAh/dock-drawers/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/otAAAh/dock-drawers/actions/workflows/ci.yml)

App groups for the Ubuntu Dock: one icon, several apps.

![A group popup next to the Ubuntu Dock](docs/screenshot.png)

- **Hover** a group to open a popup with its apps. It does not steal the keyboard focus.
- **Drag and drop** apps from the dock or the app grid into a group, sort them in the
  popup, or drag them back onto the dock.
- **No extra icons**: windows of grouped apps stay attached to the group icon. A dot marks
  running apps, a highlight marks the focused one.
- **Double-size icon** for groups with more than four apps.
- **Edit in place**: rename a group, add or remove apps, or delete the group.

## Requirements

GNOME Shell 46 with the Ubuntu Dock, which is the default on **Ubuntu 24.04 LTS**. Other
GNOME versions and the original Dash to Dock extension are not supported yet.

## Installation

Download the zip file from the
[latest release](https://github.com/otAAAh/dock-drawers/releases/latest), then run:

```bash
gnome-extensions install dock-drawers@otaaah.github.io.shell-extension.zip
```

Log out and in again, then enable the extension:

```bash
gnome-extensions enable dock-drawers@otaaah.github.io
```

## Usage

| Action | Result |
|---|---|
| Right click on a free spot of the dock → *Add Group* | Creates a group (appears after a few seconds) |
| Drag an app onto the middle of a group icon | Adds the app to the group |
| Hover or left click a group | Opens the popup |
| Drag an app inside the popup | Changes the order |
| Drag an app from the popup onto the dock | Takes it out of the group and pins it |
| Gear button in the popup | Rename the group, add or remove apps, delete the group |
| Right click a group | Full menu with all windows, unpin and quit |

Deleting a group happens without a confirmation. Its apps are pinned to the dock again.

## How groups are stored

Each group is a launcher named `group-*.desktop` in `~/.local/share/applications`. Its apps
are the desktop actions of that file, so the groups also work from the right-click menu
when the extension is disabled.

## Development

```bash
make pack      # build the zip file in build/
make install   # build and install it, then log out and in again
make test      # end-to-end tests in isolated headless GNOME sessions
tests/run.py drag_into_group   # a single test
```

The tests need a standard Ubuntu desktop (Ubuntu Dock, Files) plus `gjs` and GTK 4. They do not touch the running session.

Dock Drawers patches internal classes of the Ubuntu Dock, so updates of the dock or of
GNOME Shell can break it. Translations live in `po/`.

To publish a release, push a tag such as `v1.0.0`. GitHub Actions runs the tests and
attaches the zip file to the release.

## License

[GPL-2.0-or-later](LICENSE)
