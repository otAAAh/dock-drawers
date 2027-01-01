// SPDX-License-Identifier: GPL-2.0-or-later
// A group is a launcher named group-*.desktop. Its members are the apps that its
// desktop actions start with `gtk-launch <desktop-id>`. That file is the only place
// where a group is stored; drag and drop edits it.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as AppFavorites from 'resource:///org/gnome/shell/ui/appFavorites.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension, gettext as _, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

const DOCK_UUID = 'ubuntu-dock@ubuntu.com';
const SINGLE_ICON_MEMBERS = 4; // groups with more apps get a double-size icon
const GAP = 2;
const TILE_SIZE = 92;
const TILE_ICON_SIZE = 48;
const HOVER_OPEN_MS = 200;
const HOVER_POLL_MS = 100;
const HOVER_CLOSE_POLLS = 3; // polls outside of icon and popup until it closes

const actionGroup = action => `Desktop Action ${action}`;

function loadKeyFile(path) {
    const keyFile = new GLib.KeyFile();
    keyFile.load_from_file(path,
        GLib.KeyFileFlags.KEEP_COMMENTS | GLib.KeyFileFlags.KEEP_TRANSLATIONS);
    return keyFile;
}

function readActions(keyFile) {
    return keyFile.get_string('Desktop Entry', 'Actions').split(';').filter(a => a);
}

// -> [{action, id, name}]
function readMembers(path) {
    const keyFile = loadKeyFile(path);
    return readActions(keyFile).flatMap(action => {
        const exec = keyFile.get_string(actionGroup(action), 'Exec');
        const match = exec.match(/^gtk-launch (\S+)$/);
        const name = keyFile.get_string(actionGroup(action), 'Name');
        return match ? [{action, id: `${match[1]}.desktop`, name}] : [];
    });
}

function writeMembers(path, members) {
    const keyFile = loadKeyFile(path);
    for (const action of readActions(keyFile))
        keyFile.remove_group(actionGroup(action));
    const launch = id => `gtk-launch ${id.replace(/\.desktop$/, '')}`;
    // Exec stays as it is: a new command line makes the shell rebuild the dock icon.
    keyFile.set_string('Desktop Entry', 'Actions', members.map(m => `${m.action};`).join(''));
    for (const {action, id, name} of members) {
        keyFile.set_string(actionGroup(action), 'Name', name);
        keyFile.set_string(actionGroup(action), 'Exec', launch(id));
    }
    keyFile.save_to_file(path);
}

function readName(path) {
    return loadKeyFile(path).get_string('Desktop Entry', 'Name');
}

function writeName(path, name) {
    const keyFile = loadKeyFile(path);
    keyFile.set_string('Desktop Entry', 'Name', name);
    keyFile.save_to_file(path);
}

// Creates an empty group and returns its desktop id.
function createGroupFile(name) {
    const dir = GLib.build_filenamev([GLib.get_user_data_dir(), 'applications']);
    GLib.mkdir_with_parents(dir, 0o755);
    const id = `group-${GLib.uuid_string_random()}.desktop`;
    const keyFile = new GLib.KeyFile();
    const entry = {Type: 'Application', Name: name, Icon: 'folder', Exec: 'true', Actions: ''};
    for (const [key, value] of Object.entries(entry))
        keyFile.set_string('Desktop Entry', key, value);
    keyFile.save_to_file(GLib.build_filenamev([dir, id]));
    return id;
}

export default class DockDrawersExtension extends Extension {
    enable() {
        this._appSystem = Shell.AppSystem.get_default();
        this._tracker = Shell.WindowTracker.get_default();
        this._injections = new InjectionManager();
        this._iconProto = null;
        this._dashProto = null;
        this._dockManager = null;
        this._shimmed = new Set();
        this._highlighted = null;
        this._laterIds = new Set();

        this._loadGroups();
        this._appSystem.connectObject(
            'installed-changed', () => {
                this._loadGroups();
                this._refresh();
                this._showNewGroup();
            },
            'app-state-changed', () => this._updateGroupIcons(), this);
        AppFavorites.getAppFavorites().connectObject(
            'changed', () => this._updateGroupIcons(), this);
        Main.extensionManager.connectObject(
            'extension-state-changed', () => this._attach(), this);

        this._dragMonitor = {
            dragMotion: () => {
                this._highlight(null);
                return DND.DragMotionResult.CONTINUE;
            },
        };
        DND.addDragMonitor(this._dragMonitor);
        Main.overview.connectObject(
            'item-drag-end', () => this._highlight(null),
            'item-drag-cancelled', () => this._highlight(null), this);

        this._patchApp();
        this._attach();
    }

    disable() {
        if (this._patchId)
            GLib.source_remove(this._patchId);
        this._patchId = 0;
        this._cancelHoverOpen();
        this._closeHoverMenu();
        this._laterIds.forEach(id => global.compositor.get_laters().remove(id));
        this._laterIds = null;
        DND.removeDragMonitor(this._dragMonitor);
        this._highlight(null);
        const icons = this._groupIcons();
        this._watchMembers([]);
        Main.overview.disconnectObject(this);
        this._appSystem.disconnectObject(this);
        AppFavorites.getAppFavorites().disconnectObject(this);
        Main.extensionManager.disconnectObject(this);
        if (this._dockManager)
            this._dockManager.disconnect(this._docksReadyId);
        this._injections.clear();
        icons.forEach(icon => this._restoreIcon(icon));
        this._dockMenu?.destroy();
        this._dockMenuManager = null;
        this._newGroupId = null;
        this._newGroup = null;
        if (this._newGroupTimerId)
            GLib.source_remove(this._newGroupTimerId);
        this._newGroupTimerId = 0;
        for (const dash of this._shimmed) {
            dash._appSystem = this._appSystem;
            dash.disconnectObject(this);
            dash.reactive = dash._dockGroupWasReactive;
            delete dash._dockGroupWasReactive;
        }
        this._dashes().forEach(dash => dash._queueRedisplay());
        icons.forEach(icon => icon._updateWindows());
        this._dragMonitor = null;
        this._shimmed = null;
        this._watched = null;
        this._dockManager = null;
        this._iconProto = null;
        this._dashProto = null;
        this._injections = null;
        this._groups = null;
        this._tracker = null;
        this._appSystem = null;
    }

    // ---- groups -----------------------------------------------------------

    _loadGroups() {
        this._groups = new Map(); // Shell.App -> [{action, id, name}]
        for (const appInfo of this._appSystem.get_installed()) {
            const id = appInfo.get_id();
            if (!id?.startsWith('group-'))
                continue;
            try {
                const app = this._appSystem.lookup_app(id);
                if (app)
                    this._groups.set(app, readMembers(appInfo.get_filename()));
            } catch (e) {
                logError(e, `Dock Drawers: cannot read ${id}`);
            }
        }
        this._watchMembers([...this._groups.values()].flat().map(m => m.id));
    }

    _watchMembers(ids) {
        this._watched?.forEach(app => app.disconnectObject(this));
        this._watched = [...new Set(ids)]
            .map(id => this._appSystem.lookup_app(id)).filter(app => app);
        this._watched.forEach(app => app.connectObject(
            'windows-changed', () => this._updateGroupIcons(), this));
    }

    // Compares objects only: icons of removed drives must not be accessed any more.
    _isGroup(app) {
        return this._groups?.has(app) ?? false;
    }

    _members(app) {
        return this._groups.get(app)
            .map(({id}) => this._appSystem.lookup_app(id)).filter(a => a);
    }

    _saveMembers(app, members) {
        try {
            writeMembers(app.get_app_info().get_filename(), members);
        } catch (e) {
            logError(e, `Dock Drawers: cannot save ${app.get_id()}`);
            return false;
        }
        this._groups.set(app, members);
        return true;
    }

    _groupOf(id) {
        return [...this._groups.keys()].find(
            app => this._groups.get(app).some(m => m.id === id)) ?? null;
    }

    _leaveGroup(id) {
        const group = this._groupOf(id);
        return !group ||
            this._saveMembers(group, this._groups.get(group).filter(m => m.id !== id));
    }

    _moveToGroup(group, {id, name}) {
        const members = this._groups.get(group);
        const base = id.replace(/\.desktop$/, '').replace(/[^A-Za-z0-9-]/g, '-');
        if (!this._saveMembers(group, [...members, {action: base, id, name}]))
            return;
        const previous = [...this._groups.keys()].find(
            app => app !== group && this._groups.get(app).some(m => m.id === id));
        if (previous)
            this._saveMembers(previous, this._groups.get(previous).filter(m => m.id !== id));
        const favorites = AppFavorites.getAppFavorites();
        if (favorites.isFavorite(id))
            favorites.removeFavorite(id);
        this._membersChanged();
    }

    _moveToDock(group, {id}) {
        if (!this._leaveGroup(id))
            return;
        const favorites = AppFavorites.getAppFavorites();
        const index = favorites.getFavorites().indexOf(group);
        favorites.addFavoriteAtPos(id, index < 0 ? -1 : index + 1);
        this._membersChanged();
    }

    _rename(group, name) {
        const path = group.get_app_info().get_filename();
        try {
            if (name && name !== readName(path))
                writeName(path, name);
        } catch (e) {
            logError(e, `Dock Drawers: cannot rename ${group.get_id()}`);
        }
    }

    // The apps of the group go back to the dock one by one.
    _deleteGroup(group) {
        const members = this._groups.get(group);
        try {
            Gio.File.new_for_path(group.get_app_info().get_filename()).delete(null);
        } catch (e) {
            logError(e, `Dock Drawers: cannot delete ${group.get_id()}`);
            return;
        }
        const favorites = AppFavorites.getAppFavorites();
        const index = favorites.getFavorites().indexOf(group);
        this._groups.delete(group);
        favorites.removeFavorite(group.get_id());
        members.forEach(({id}, i) => favorites.addFavoriteAtPos(id, index < 0 ? -1 : index + i));
        this._membersChanged();
    }

    // The shell needs some seconds to notice a new launcher, see _showNewGroup().
    _addGroup() {
        try {
            this._newGroupId = createGroupFile(_('New Group'));
            Main.notify(_('Creating group'), _('It will appear in the dock in a few seconds.'));
        } catch (e) {
            logError(e, 'Dock Drawers: cannot create a group');
        }
    }

    _showNewGroup() {
        const app = this._newGroupId ? this._appSystem.lookup_app(this._newGroupId) : null;
        if (!app)
            return;
        AppFavorites.getAppFavorites().addFavorite(this._newGroupId);
        this._newGroupId = null;
        this._newGroup = app; // opened for editing once its icon exists
    }

    _membersChanged() {
        this._watchMembers([...this._groups.values()].flat().map(m => m.id));
        this._refresh();
    }

    // ---- dock -------------------------------------------------------------

    // Members are only hidden while their group is pinned, so no window gets lost.
    _ungroupedRunning() {
        const hidden = new Set();
        for (const [app, members] of this._groups) {
            if (AppFavorites.getAppFavorites().isFavorite(app.get_id()))
                members.forEach(m => hidden.add(m.id));
        }
        return this._appSystem.get_running().filter(a => !hidden.has(a.get_id()));
    }

    _dashes() {
        return (this._dockManager?._allDocks ?? []).map(dock => dock.dash);
    }

    _groupIcons() {
        return this._dashes().flatMap(dash => dash.getAppIcons())
            .filter(icon => this._isGroup(icon.app));
    }

    _updateGroupIcons() {
        this._groupIcons().forEach(icon => icon._updateWindows());
    }

    _refresh() {
        this._groupIcons().forEach(icon => this._styleIcon(icon));
        this._dashes().forEach(dash => dash._queueRedisplay());
        this._updateGroupIcons();
    }

    _attach() {
        const manager = Main.extensionManager.lookup(DOCK_UUID)?.stateObj
            ? this._findDockManager() : null;
        if (manager === this._dockManager)
            return;
        // A destroyed manager has dropped its own signal handlers and docks.
        this._dockManager = manager;
        this._shimmed.clear();
        if (!manager)
            return;
        this._docksReadyId = manager.connect('docks-ready', () => this._attachDocks());
        this._attachDocks();
    }

    _findDockManager() {
        if (this._dockModule)
            return this._dockModule.dockManager ?? null;
        // Same URI as the shell used, so this yields the already running module.
        const dir = Main.extensionManager.lookup(DOCK_UUID).dir;
        import(dir.get_child('extension.js').get_uri()).then(module => {
            this._dockModule = module;
            if (this._groups)
                this._attach();
        }).catch(e => logError(e, 'Dock Drawers: cannot load the dock module'));
        return null;
    }

    _attachDocks() {
        this._shimmed.clear();
        for (const dash of this._dashes()) {
            // The dash only uses _appSystem for get_running() once it is set up.
            dash._appSystem = {
                get_running: () => {
                    this._queuePatchIcons();
                    return this._ungroupedRunning();
                },
            };
            this._shimmed.add(dash);
            dash.connectObject('destroy', () => this._shimmed.delete(dash), this);
            this._patchDash(dash);
            this._enableDockMenu(dash);
        }
        this._patchIcons();
        this._refresh();
    }

    // At login the dash may still be empty; its first redisplay creates the icons.
    _queuePatchIcons() {
        if (this._iconProto || this._patchId)
            return;
        this._patchId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._patchId = 0;
            this._patchIcons();
            this._updateGroupIcons();
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- icons ------------------------------------------------------------

    _isHorizontal() {
        const side = this._dockManager?.settings.get_enum('dock-position') ?? St.Side.LEFT;
        return side === St.Side.TOP || side === St.Side.BOTTOM;
    }

    _isDouble(app) {
        return this._members(app).length > SINGLE_ICON_MEMBERS;
    }

    // App icon with a dot while the app runs and a highlight while it has the focus.
    // The dot sits below the icon, or left of it if the cell is for a popup tile.
    _createCell(app, size, dotLeft = false) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const cell = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            width: (dotLeft ? size + 20 : size) * scaleFactor,
            height: (dotLeft ? size + 4 : size) * scaleFactor,
        });
        const texture = app.create_icon_texture(size);
        texture.set({
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        cell.add_child(texture);
        cell._dot = new St.Widget({
            style_class: 'dock-group-dot',
            x_expand: true,
            y_expand: true,
            x_align: dotLeft ? Clutter.ActorAlign.START : Clutter.ActorAlign.CENTER,
            y_align: dotLeft ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.END,
        });
        cell._dotLeft = dotLeft;
        cell.add_child(cell._dot);
        cell._app = app;
        this._updateCell(cell);
        return cell;
    }

    _updateCell(cell) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const running = cell._app.get_n_windows() > 0;
        const active = running && this._tracker.focus_app === cell._app;
        cell._dot.visible = running;
        const length = (active ? 12 : 4) * scaleFactor;
        const thickness = 4 * scaleFactor;
        cell._dot.set_size(...cell._dotLeft ? [thickness, length] : [length, thickness]);
        if (active)
            cell.add_style_class_name('dock-group-cell-active');
        else
            cell.remove_style_class_name('dock-group-cell-active');
    }

    _updateCells(appIcon) {
        appIcon.icon.icon?._cells?.forEach(cell => this._updateCell(cell));
        appIcon._menu?._dockGroupTiles?.forEach(tile => this._updateCell(tile._cell));
    }

    // Grid of the member icons. A double icon is twice as long along the dock.
    _createGroupTexture(app, iconSize, double) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const apps = this._members(app);
        const horizontal = double && this._isHorizontal();
        if (apps.length === 0) {
            return new St.Icon({
                gicon: app.get_icon(), icon_size: iconSize, fallback_icon_name: 'folder',
            });
        }
        const length = double ? 2 * iconSize : iconSize;
        const columns = !double && apps.length > SINGLE_ICON_MEMBERS ? 3 : 2;
        const cell = (iconSize - (columns - 1) * GAP) / columns;

        const grid = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            width: (horizontal ? length : iconSize) * scaleFactor,
            height: (horizontal ? iconSize : length) * scaleFactor,
        });
        grid._cells = [];
        const add = (member, across, along, size) => {
            const texture = this._createCell(member, Math.floor(size));
            grid._cells.push(texture);
            const [x, y] = horizontal ? [along, across] : [across, along];
            texture.set_position(Math.round(x * scaleFactor), Math.round(y * scaleFactor));
            grid.add_child(texture);
        };

        // Five apps fill the double icon exactly when the first one is shown large.
        let start = 0;
        if (double && apps.length === SINGLE_ICON_MEMBERS + 1) {
            add(apps.shift(), 0, 0, iconSize - GAP);
            start = iconSize;
        }
        const rows = Math.ceil(apps.length / columns);
        const pitch = (length - start) / Math.max(rows, 1);
        const size = Math.min(cell, pitch - GAP);
        apps.forEach((member, i) => add(member,
            (i % columns) * (cell + GAP) + (cell - size) / 2,
            start + Math.floor(i / columns) * pitch + (pitch - size) / 2, size));
        return grid;
    }

    _styleIcon(appIcon) {
        const {icon, app} = appIcon;
        // BaseIcon is always square, so the width has to be set explicitly.
        const updateWidth = () => {
            if (!icon.get_stage())
                return;
            const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
            const factor = this._isHorizontal() && this._isDouble(app) ? 2 : 1;
            icon.width = factor * icon.iconSize * scaleFactor +
                icon.get_theme_node().get_horizontal_padding();
        };
        icon.createIcon = size => this._createGroupTexture(app, size, this._isDouble(app));
        if (!appIcon._dockGroupStyleId) {
            appIcon._dockGroupStyleId = icon.connect_after('style-changed', updateWidth);
            this._enableHover(appIcon);
        }
        if (this._newGroup === app) {
            this._newGroup = null;
            // Wait for the icon's fade-in, the popup is placed next to its final size.
            this._newGroupTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                this._newGroupTimerId = 0;
                const current = this._groupIcons().find(i => i.app === app);
                if (current)
                    this._editGroup(current);
                return GLib.SOURCE_REMOVE;
            });
        }
        icon.update();
        updateWidth();
    }

    _restoreIcon(appIcon) {
        const {icon} = appIcon;
        icon.disconnect(appIcon._dockGroupStyleId);
        delete appIcon._dockGroupStyleId;
        appIcon.disconnect(appIcon._dockGroupHoverId);
        delete appIcon._dockGroupHoverId;
        appIcon.disconnect(appIcon._dockGroupDestroyId);
        delete appIcon._dockGroupDestroyId;
        delete appIcon._menuManager._onMenuOpenState;
        if (appIcon._menu) {
            appIcon._menu.close();
            delete appIcon._menu._rebuildMenu;
            delete appIcon._menu.update;
            appIcon._menu.disconnect(appIcon._menu._dockGroupCloseId);
        }
        icon.createIcon = size => appIcon.app.create_icon_texture(size);
        icon.width = -1;
        icon.update();
    }

    _highlight(appIcon) {
        this._highlighted?.remove_style_pseudo_class('hover');
        this._highlighted = appIcon;
        appIcon?.add_style_pseudo_class('hover');
    }

    // ---- hover ------------------------------------------------------------

    _enableHover(appIcon) {
        // A menu normally grabs all input. One opened by hovering must not do so, or
        // it would swallow what is being typed into a window.
        const manager = appIcon._menuManager;
        const onOpenState = manager._onMenuOpenState;
        manager._onMenuOpenState = (menu, open) => {
            if (!open || !appIcon._dockGroupHovering)
                onOpenState.call(manager, menu, open);
        };
        appIcon._dockGroupHoverId = appIcon.connect('notify::hover', () => {
            this._cancelHoverOpen();
            if (!appIcon.hover)
                return;
            this._hoverOpenId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_OPEN_MS, () => {
                this._hoverOpenId = 0;
                this._openHoverMenu(appIcon);
                return GLib.SOURCE_REMOVE;
            });
        });
        appIcon._dockGroupDestroyId = appIcon.connect('destroy', () => this._cancelHoverOpen());
    }

    _cancelHoverOpen() {
        if (this._hoverOpenId)
            GLib.source_remove(this._hoverOpenId);
        this._hoverOpenId = 0;
    }

    _buttonPressed() {
        const [, , modifiers] = global.get_pointer();
        return (modifiers & (Clutter.ModifierType.BUTTON1_MASK |
            Clutter.ModifierType.BUTTON2_MASK | Clutter.ModifierType.BUTTON3_MASK)) !== 0;
    }

    _openHoverMenu(appIcon) {
        // Main.modalCount: another menu or a drag is active.
        if (!appIcon.hover || appIcon._menu?.isOpen || this._buttonPressed() ||
            (Main.modalCount > 0 && !Main.overview.visible))
            return;
        this._closeHoverMenu();
        appIcon._dockGroupHovering = true;
        appIcon._dockGroupTilesOnly = true;
        appIcon.popupMenu();
        appIcon._dockGroupTilesOnly = false;
        appIcon._dockGroupHovering = false;

        const menu = appIcon._menu;
        this._hoverMenu = menu;
        let outside = 0;
        this._hoverPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOVER_POLL_MS, () => {
            if (menu.isOpen) {
                const inside = this._buttonPressed() || this._pointerAt(appIcon, menu.actor);
                outside = inside ? 0 : outside + 1;
                if (outside < HOVER_CLOSE_POLLS)
                    return GLib.SOURCE_CONTINUE;
            }
            this._hoverPollId = 0;
            this._closeHoverMenu();
            return GLib.SOURCE_REMOVE;
        });
    }

    _pointerAt(...actors) {
        const [x, y] = global.get_pointer();
        return actors.some(actor => {
            const [left, top] = actor.get_transformed_position();
            const [width, height] = actor.get_transformed_size();
            return x >= left && x < left + width && y >= top && y < top + height;
        });
    }

    _closeHoverMenu() {
        if (this._hoverPollId)
            GLib.source_remove(this._hoverPollId);
        this._hoverPollId = 0;
        const menu = this._hoverMenu;
        this._hoverMenu = null;
        if (menu?.isOpen)
            menu.close();
    }

    // ---- menu -------------------------------------------------------------

    // Replaces the plain action items of the dock menu by tiles with the app icons.
    _fillMenu(menu, appIcon) {
        const group = appIcon.app;
        const appInfo = group.get_app_info();
        const names = appInfo.list_actions().map(a => appInfo.get_action_name(a));
        const items = menu._getMenuItems();
        const first = items.findIndex((_item, i) =>
            names.every((name, n) => items[i + n]?.label?.text === name));
        if (first < 0)
            return;
        items.slice(first, first + names.length).forEach(item => item.destroy());

        menu._dockGroupItem = this._createTileItem(menu, appIcon);
        menu.addMenuItem(menu._dockGroupItem, first);
        this._showTilesOnly(menu);
    }

    _rebuildTiles(menu, appIcon) {
        this._rename(appIcon.app, menu._dockGroupEntry?.text.trim());
        const index = menu._getMenuItems().indexOf(menu._dockGroupItem);
        menu._dockGroupItem.destroy();
        menu._dockGroupItem = this._createTileItem(menu, appIcon);
        menu.addMenuItem(menu._dockGroupItem, index);
    }

    _later(callback) {
        const id = global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laterIds.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._laterIds.add(id);
    }

    // Editing needs the keyboard, so the popup is opened again with an input grab.
    _editGroup(appIcon) {
        this._closeHoverMenu();
        appIcon._menu?.close();
        appIcon._dockGroupEditing = true;
        appIcon._dockGroupTilesOnly = true;
        appIcon.popupMenu();
        appIcon._dockGroupTilesOnly = false;
        appIcon._menu._dockGroupEntry?.grab_key_focus();
    }

    _menuClosed(menu, appIcon) {
        if (!appIcon._dockGroupEditing)
            return;
        appIcon._dockGroupEditing = false;
        if (this._groups?.has(appIcon.app))
            this._rename(appIcon.app, menu._dockGroupEntry?.text.trim());
        menu._dockGroupEntry = null;
    }

    _createButton(styleClass, iconName, name, callback) {
        const button = new St.Button({
            style_class: styleClass,
            child: new St.Icon({icon_name: iconName}),
            can_focus: true,
            track_hover: true,
            accessible_name: name,
            y_align: Clutter.ActorAlign.CENTER,
        });
        button.connect('clicked', () => this._later(callback));
        return button;
    }

    _createHeader(menu, appIcon) {
        const group = appIcon.app;
        const name = readName(group.get_app_info().get_filename());
        const header = new St.BoxLayout({style_class: 'dock-group-header', x_expand: true});
        menu._dockGroupEntry = null;
        if (!appIcon._dockGroupEditing) {
            header.add_child(new St.Label({
                text: name,
                style_class: 'dock-group-title',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            header.add_child(this._createButton('dock-group-button',
                'emblem-system-symbolic', _('Edit Group'), () => this._editGroup(appIcon)));
            return header;
        }
        const entry = new St.Entry({text: name, can_focus: true, x_expand: true});
        entry.clutter_text.connect('activate', () => this._later(() => menu.close()));
        menu._dockGroupEntry = entry;
        header.add_child(entry);
        header.add_child(this._createButton('dock-group-button',
            'user-trash-symbolic', _('Delete Group'), () => {
                appIcon._dockGroupEditing = false;
                menu.close();
                this._deleteGroup(group);
            }));
        header.add_child(this._createButton('dock-group-button',
            'object-select-symbolic', _('Done'), () => menu.close()));
        return header;
    }

    // Opens the app grid; apps are added by dragging them onto the group.
    _createAddTile(menu) {
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const content = new St.BoxLayout({vertical: true, x_expand: true, y_expand: true});
        content.add_child(new St.Icon({
            icon_name: 'list-add-symbolic',
            icon_size: TILE_ICON_SIZE / 2,
            height: (TILE_ICON_SIZE + 4) * scaleFactor,
            x_align: Clutter.ActorAlign.CENTER,
        }));
        content.add_child(new St.Label({
            text: _('Add'),
            style_class: 'dock-group-tile-label',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        const tile = new St.Button({
            style_class: 'dock-group-tile',
            width: TILE_SIZE * scaleFactor,
            height: TILE_SIZE * scaleFactor,
            can_focus: true,
            track_hover: true,
            child: content,
        });
        tile.connect('clicked', () => this._later(() => {
            menu.close();
            Main.overview.showApps();
        }));
        return tile;
    }

    // A left click only shows the tiles, a right click the whole menu.
    _showTilesOnly(menu) {
        if (menu._dockGroupTilesOnly) {
            menu._getMenuItems().filter(item => item !== menu._dockGroupItem)
                .forEach(item => (item.actor ?? item).hide());
        }
    }

    _createTileItem(menu, appIcon) {
        const group = appIcon.app;
        const editing = appIcon._dockGroupEditing;
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const tileSize = TILE_SIZE * scaleFactor;
        const box = new St.Widget({
            layout_manager: new Clutter.FixedLayout(),
            reactive: true,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        const tiles = this._groups.get(group).flatMap(member => {
            const app = this._appSystem.lookup_app(member.id);
            return app ? [this._createTile(menu, appIcon, member, app)] : [];
        });
        menu._dockGroupTiles = tiles;
        tiles.forEach(tile => box.add_child(tile));

        const addTile = editing || tiles.length === 0 ? this._createAddTile(menu) : null;
        const count = tiles.length + (addTile ? 1 : 0);
        const columns = count === 4 ? 2 : Math.min(count, 3);
        box.set_size(columns * tileSize, Math.ceil(count / columns) * tileSize);
        if (addTile) {
            box.add_child(addTile);
            addTile.set_position(((count - 1) % columns) * tileSize,
                Math.floor((count - 1) / columns) * tileSize);
        }
        const arrange = animate => tiles.forEach((tile, i) => {
            const x = (i % columns) * tileSize;
            const y = Math.floor(i / columns) * tileSize;
            if (animate)
                tile.ease({x, y, duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
            else
                tile.set_position(x, y);
        });
        arrange(false);

        // The slot under the pointer decides, so moving tiles cannot cause flicker.
        box._delegate = {
            handleDragOver: (source, actor, x, y) => {
                const from = tiles.indexOf(source);
                if (from < 0)
                    return DND.DragMotionResult.CONTINUE;
                const slot = Math.floor(y / tileSize) * columns + Math.floor(x / tileSize);
                const to = Math.clamp(slot, 0, tiles.length - 1);
                if (to !== from) {
                    tiles.splice(to, 0, ...tiles.splice(from, 1));
                    arrange(true);
                }
                return DND.DragMotionResult.MOVE_DROP;
            },
            acceptDrop: source => {
                if (!tiles.includes(source))
                    return false;
                // Compare ids: the members may have been reloaded since the popup opened.
                const shown = tiles.map(tile => tile.dockGroupMember);
                const hidden = this._groups.get(group)
                    .filter(m => !shown.some(({id}) => id === m.id));
                if (this._saveMembers(group, [...shown, ...hidden]))
                    this._membersChanged();
                return true;
            },
        };
        // Back to the saved order, unless the drop has just saved a new one.
        box._reset = () => {
            const ids = (this._groups?.get(group) ?? []).map(m => m.id);
            tiles.sort((a, b) =>
                ids.indexOf(a.dockGroupMember.id) - ids.indexOf(b.dockGroupMember.id));
            arrange(true);
        };

        const item = new PopupMenu.PopupBaseMenuItem({
            activate: false, hover: false, can_focus: false,
        });
        item.remove_style_class_name('popup-inactive-menu-item');
        item.track_hover = false; // only the tiles react to the pointer
        const layout = new St.BoxLayout({vertical: true, x_expand: true});
        layout.add_child(this._createHeader(menu, appIcon));
        layout.add_child(box);
        item.add_child(layout);
        return item;
    }

    _createTile(menu, appIcon, member, app) {
        const group = appIcon.app;
        const editing = appIcon._dockGroupEditing;
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const content = new St.BoxLayout({vertical: true, x_expand: true, y_expand: true});
        const tile = new St.Button({
            style_class: 'dock-group-tile',
            width: TILE_SIZE * scaleFactor,
            height: TILE_SIZE * scaleFactor,
            can_focus: true,
            track_hover: true,
            accessible_name: member.name,
            child: content,
        });
        tile._cell = this._createCell(app, TILE_ICON_SIZE, true);
        tile._cell.x_align = Clutter.ActorAlign.CENTER;
        content.add_child(tile._cell);
        const label = new St.Label({
            text: member.name,
            style_class: 'dock-group-tile-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        content.add_child(label);

        if (editing) {
            const remove = this._createButton('dock-group-remove',
                'window-close-symbolic', _('Remove %s').format(member.name), () => {
                    if (this._leaveGroup(member.id))
                        this._membersChanged();
                    this._rebuildTiles(menu, appIcon);
                });
            remove.set({
                x_expand: true,
                y_expand: true,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.START,
            });
            tile._cell.add_child(remove);
        }

        tile.connect('clicked', () => {
            if (editing)
                return;
            menu.close();
            app.activate(); // focuses a running app and starts it otherwise
            menu.emit('activate-window', null);
        });

        tile.dockGroupMember = member;
        tile.dockGroup = group;
        tile.dockGroupMenu = menu;
        tile._delegate = tile;
        tile.getDragActor = () => app.create_icon_texture(TILE_ICON_SIZE);
        tile.getDragActorSource = () => tile._cell;
        const draggable = DND.makeDraggable(tile, {timeoutThreshold: 200});
        draggable.connect('drag-begin', () => (tile.opacity = 90));
        draggable.connect('drag-end', () => {
            tile.opacity = 255;
            tile.get_parent()?._reset();
        });
        return tile;
    }

    // ---- patches ----------------------------------------------------------

    _patchApp() {
        const ext = this;
        this._injections.overrideMethod(Shell.App.prototype, 'can_open_new_window', original =>
            function () {
                return !ext._isGroup(this) && original.call(this);
            });
        this._injections.overrideMethod(Shell.App.prototype, 'create_icon_texture', original =>
            function (size) {
                return ext._isGroup(this)
                    ? ext._createGroupTexture(this, size, false)
                    : original.call(this, size);
            });
    }

    // Right click on a free spot of the dock.
    _enableDockMenu(dash) {
        dash._dockGroupWasReactive ??= dash.reactive;
        dash.reactive = true;
        dash.connectObject('button-press-event', (_actor, event) => {
            if (event.get_button() !== 3)
                return Clutter.EVENT_PROPAGATE;
            this._dockMenu?.destroy();
            const [x, y] = event.get_coords();
            Main.layoutManager.setDummyCursorGeometry(x, y, 0, 0);
            const side = this._dockManager.settings.get_enum('dock-position');
            const menu = new PopupMenu.PopupMenu(Main.layoutManager.dummyCursor, 0.5, side);
            menu.addAction(_('Add Group'), () => this._addGroup());
            Main.uiGroup.add_child(menu.actor);
            this._dockMenuManager = new PopupMenu.PopupMenuManager(dash);
            this._dockMenuManager.addMenu(menu);
            menu.connect('destroy', () => (this._dockMenu = null));
            this._dockMenu = menu;
            menu.open();
            return Clutter.EVENT_STOP;
        }, this);
    }

    // Accepts items dragged out of a group menu on the dock itself.
    _patchDash(dash) {
        if (this._dashProto)
            return;
        let proto = dash;
        while (proto && !Object.hasOwn(proto, 'handleDragOver'))
            proto = Object.getPrototypeOf(proto);
        if (!proto)
            return;
        this._dashProto = proto;

        const ext = this;
        this._injections.overrideMethod(proto, 'handleDragOver', original =>
            function (source, ...args) {
                if (!source?.dockGroupMember)
                    return original.call(this, source, ...args);
                return DND.DragMotionResult.MOVE_DROP;
            });
        this._injections.overrideMethod(proto, 'acceptDrop', original =>
            function (source, ...args) {
                if (!source?.dockGroupMember)
                    return original.call(this, source, ...args);
                ext._afterDrop(source, () =>
                    ext._moveToDock(source.dockGroup, source.dockGroupMember));
                return true;
            });
    }

    // The drag source may be destroyed by the change, so wait until the drag is over.
    _afterDrop(source, callback) {
        const menu = source.dockGroupMenu;
        this._later(() => {
            menu?.close();
            callback();
        });
    }

    // What a drag source would add to the group, or null.
    _memberFromSource(group, source) {
        let member = source?.dockGroupMember ?? null;
        if (!member && source instanceof AppDisplay.AppIcon) {
            const {app} = source;
            if (!this._isGroup(app) && !app.location && !app.is_window_backed())
                member = {id: app.get_id(), name: app.get_name()};
        }
        if (!member || this._groups.get(group).some(m => m.id === member.id))
            return null;
        return member;
    }

    _patchIcons() {
        if (this._iconProto)
            return;
        let proto = this._dashes().flatMap(dash => dash.getAppIcons())[0];
        while (proto && !Object.hasOwn(proto, 'getWindows'))
            proto = Object.getPrototypeOf(proto);
        if (!proto)
            return;
        this._iconProto = proto;

        const ext = this;
        const override = (name, forGroup) =>
            this._injections.overrideMethod(proto, name, original =>
                function (...args) {
                    return ext._isGroup(this.app)
                        ? forGroup.call(this, original, ...args)
                        : original.call(this, ...args);
                });

        override('activate', function (original, button) {
            if (button && button !== 1)
                return;
            ext._cancelHoverOpen();
            if (this._menu?.isOpen) // already opened by hovering
                return;
            this._dockGroupTilesOnly = true;
            this.popupMenu();
            this._dockGroupTilesOnly = false;
        });
        override('popupMenu', function (original) {
            ext._cancelHoverOpen();
            ext._closeHoverMenu();
            if (this._menu)
                this._menu._dockGroupTilesOnly = this._dockGroupTilesOnly;
            const result = original.call(this);
            const menu = this._menu;
            if (!Object.hasOwn(menu, '_rebuildMenu')) {
                const {_rebuildMenu: rebuild, update} = menu;
                menu._dockGroupCloseId = menu.connect('open-state-changed',
                    (_menu, open) => !open && ext._menuClosed(menu, this));
                menu._dockGroupTilesOnly = this._dockGroupTilesOnly;
                menu._rebuildMenu = () => {
                    rebuild.call(menu);
                    ext._fillMenu(menu, this);
                };
                menu.update = () => {
                    update.call(menu);
                    ext._showTilesOnly(menu);
                };
                ext._fillMenu(menu, this);
            }
            return result;
        });
        override('getWindows', function () {
            return ext._members(this.app).flatMap(app => app.get_windows());
        });
        override('ownsWindow', function (original, window) {
            return ext._members(this.app).includes(ext._tracker.get_window_app(window));
        });
        override('_updateState', function (original) {
            if (!this._dockGroupStyleId)
                ext._styleIcon(this);
            original.call(this);
            ext._updateCells(this);
        });
        override('_updateRunningState', function () {
            this.running = this.windowsCount > 0;
        });
        override('_updateFocusState', function () {
            this.focused = this.running &&
                ext._members(this.app).includes(ext._tracker.focus_app);
            ext._updateCells(this);
        });

        // The outer quarters of the icon stay free for sorting the dock itself.
        const inDropZone = (icon, x, y) => {
            const pos = ext._isHorizontal() ? x / icon.width : y / icon.height;
            return pos > 0.25 && pos < 0.75;
        };
        override('handleDragOver', function (original, source, actor, x, y) {
            if (!inDropZone(this, x, y) || !ext._memberFromSource(this.app, source))
                return DND.DragMotionResult.CONTINUE;
            ext._highlight(this);
            return DND.DragMotionResult.COPY_DROP;
        });
        override('acceptDrop', function (original, source, actor, x, y) {
            const member = inDropZone(this, x, y) && ext._memberFromSource(this.app, source);
            if (!member)
                return false;
            ext._highlight(null);
            ext._afterDrop(source, () => ext._moveToGroup(this.app, member));
            return true;
        });
    }
}
