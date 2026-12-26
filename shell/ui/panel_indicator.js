// SPDX-License-Identifier: GPL-3.0-or-later
// GNOME Shell top-bar status area menu and mode switcher indicator for Tile.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { focus_direction } from '../window/controller_workspace.js';

function toggle_item(label, active, connect) {
    const toggle = new PopupMenu.PopupSwitchMenuItem(label, active);
    toggle.label.set_y_align(Clutter.ActorAlign.CENTER);
    toggle.connect('toggled', (_item, state) => connect(state));
    return toggle;
}

const TileButton = GObject.registerClass(
    class TileButton extends PanelMenu.Button {
        _init(ext) {
            super._init(0.0, _('Tile Auto-Tiler'), false);
            this.ext = ext;
            this._disable_click_gesture();
            this.icon_grid = Gio.icon_new_for_string(`${ext.path}/icons/tile-grid-symbolic.svg`);
            this.icon_strip = Gio.icon_new_for_string(`${ext.path}/icons/tile-strip-symbolic.svg`);
            this.icon_float = Gio.icon_new_for_string(`${ext.path}/icons/tile-float-symbolic.svg`);
            this.icon = new St.Icon({ gicon: this._icon_for_mode(ext.mode), style_class: 'system-status-icon' });
            this.add_child(this.icon);
            this.connect('button-press-event', (_actor, event) => this._on_button_press(event));
            this.connect('touch-event', (_actor, event) => this._on_touch_event(event));
            this.connect('scroll-event', (_actor, event) => this._on_scroll_event(event));
        }

        _disable_click_gesture() {
            this._clickGesture.set_enabled(false);
            if (this._clickGesture.get_actor() === this) this.remove_action(this._clickGesture);
        }

        setMenu(menu) {
            super.setMenu(menu);
            this._disable_click_gesture();
        }

        _icon_for_mode(mode) {
            if (mode === 'strip') return this.icon_strip;
            return mode === 'float' ? this.icon_float : this.icon_grid;
        }

        sync_icon(mode) {
            if (this.icon) this.icon.gicon = this._icon_for_mode(mode);
        }

        _on_button_press(event) {
            const btn = event.get_button();
            if (btn === Clutter.BUTTON_PRIMARY) {
                this.menu.close(true);
                this.ext.cycle_mode();
                return Clutter.EVENT_STOP;
            }
            if (btn === Clutter.BUTTON_SECONDARY) {
                this.menu.toggle();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }

        _on_touch_event(event) {
            if (event.type() !== Clutter.EventType.TOUCH_BEGIN) return Clutter.EVENT_PROPAGATE;
            this.menu.toggle();
            return Clutter.EVENT_STOP;
        }

        _on_scroll_event(event) {
            if (!this.ext.auto_tiler?.is_strip) return Clutter.EVENT_PROPAGATE;
            const dir = event.get_scroll_direction();
            if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) {
                focus_direction(this.ext, 'left');
                return Clutter.EVENT_STOP;
            }
            if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) {
                focus_direction(this.ext, 'right');
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }
    },
);

const MODE_LABELS = Object.freeze([
    ['grid', 'Grid'],
    ['strip', 'Strip'],
    ['float', 'Float'],
]);

export class Indicator {
    constructor(ext) {
        this.ext = ext;
        this.button = new TileButton(ext);
        this.mode_items = new Map();
        this._build_menu(ext, this.button.menu);
        this.sync_mode(ext.mode);
        Main.panel.addToStatusArea('tile', this.button);
    }

    _build_menu(ext, menu) {
        const add_action = (label, cb) => {
            const item = new PopupMenu.PopupMenuItem(_(label));
            item.connect('activate', () => {
                menu.close(true);
                cb();
            });
            menu.addMenuItem(item);
            return item;
        };
        for (const [mode_id, title] of MODE_LABELS) {
            this.mode_items.set(mode_id, add_action(title, () => ext.set_mode(mode_id)));
        }
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        add_action('Retile Workspace', () => ext.retile_workspace());
        add_action('Floating Window Exceptions…', () => ext.exception_dialog.open());
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.active_hint = toggle_item(_('Show Active Border'),
            ext.settings.active_hint(), (v) => ext.settings.set_active_hint(v));
        this.smart_gaps = toggle_item(_('Smart Gaps'),
            ext.settings.smart_gaps(), (v) => ext.settings.set_smart_gaps(v));
        menu.addMenuItem(this.active_hint);
        menu.addMenuItem(this.smart_gaps);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        add_action('Settings & About…', () => ext.extension.openPreferences());
    }

    sync_mode(mode) {
        this.button.sync_icon(mode);
        for (const [mode_id, item] of this.mode_items.entries()) {
            item.setOrnament(mode_id === mode ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
        }
    }

    destroy() {
        this.button?.destroy();
        this.button = null;
    }
}
