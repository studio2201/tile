// SPDX-License-Identifier: GPL-3.0-or-later
// Mutter Meta.Window wrapper (`ShellWindow`) bridging ECS entities to GNOME Shell window actors.

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import { Rectangle } from '../../core/engine/geom/rectangle.js';
import { place_cursor_on_rect } from './window_border.js';

// GNOME OS's lock screen (org.openooda.screensaver) is an ordinary NORMAL window
// that lives in the user session and is not signalled by a session-mode change.
const SCREEN_LOCK_PATTERN = /screensaver|screen[-_ ]?shield/i;
const UNBLOCK_MS = 180;

export function is_screen_lock_window(meta) {
    const app_id = meta.get_gtk_application_id() ?? '';
    return SCREEN_LOCK_PATTERN.test(app_id) || SCREEN_LOCK_PATTERN.test(meta.get_wm_class() ?? '');
}

export class ShellWindow {
    constructor(entity, window, ext) {
        Object.assign(this, {
            entity, meta: window, ext, grab: false, awaiting_first_restack: false, _unmanaged: false,
            stack: null, stack_Previously_hidden: false, smart_gapped: false, prev_rect: null,
            target_rect: null, _move_seq: 0, _pending_move: false, _unblock_timer: null,
            _last_requested_rect: null, _float_cache: null, window_signals: [],
        });
        this.known_workspace = ext.should_ignore_workspace(window.get_monitor()) ? 0 : this.workspace_id();
        this.bind_window_events();
        this.update_border_layout();
    }

    bind_window_events() {
        const connect = (sig, cb) => this.window_signals.push(this.meta.connect(sig, cb));
        const on_unmanage = () => { this._unmanaged = true; this.ext.on_destroy(this.entity); };
        connect('unmanaging', on_unmanage);
        connect('unmanaged', on_unmanage);
        connect('size-changed', () => this.window_changed());
        connect('position-changed', () => this.window_changed());
        connect('workspace-changed', () => this.workspace_changed());
        connect('notify::wm-class', () => this.wm_class_changed());
        connect('notify::window-type', () => this.wm_class_changed());
        connect('notify::title', () => this.wm_class_changed());
        connect('notify::on-all-workspaces', () => this.wm_class_changed());
        connect('notify::minimized', () => this.ext.on_minimize(this));
        const on_max = () => { this._last_requested_rect = null; this.update_border_layout(); };
        connect('notify::maximized-horizontally', on_max);
        connect('notify::maximized-vertically', on_max);
        connect('notify::fullscreen', () => {
            this.update_border_layout();
            if (this.meta.is_fullscreen()) {
                if (this.ext.auto_tiler?.is_strip) {
                    const wid = this.ext.workspace_id(this);
                    const strip = this.ext.auto_tiler.strips.get(`${wid[0]}:${wid[1]}`);
                    if (strip) this.ext.auto_tiler.arrange_strip(this.ext, strip);
                    else this.ext.sync_strip_peeks?.(wid, null);
                }
                for (const s of this.ext.auto_tiler?.forest?.stacks?.values?.() ?? []) s.sync_visibility?.();
            } else {
                this._last_requested_rect = null;
                if (this.ext.auto_tiler !== null) this.ext.retile_workspace();
                else this.ext.on_window_changed(this);
            }
        });
    }

    activate(move_mouse = true) {
        // Mutter asserts on raise/focus before a new window is mapped into its stack.
        if (this.awaiting_first_restack) return;
        if (this._unmanaged || !this.meta?.mapped || !this.actor_exists()) return;
        const ext = this.ext, ws = this.meta.get_workspace();
        this.meta.unminimize();
        if (ws) ws.activate_with_focus(this.meta, global.get_current_time());
        else this.meta.activate(global.get_current_time());
        if (move_mouse && ext.settings.mouse_cursor_follow()) {
            place_cursor_on_rect(this.target_rect ?? this.rect(), ext.settings.mouse_cursor_focus_location());
        }
    }

    actor_exists() {
        if (this._unmanaged || !this.meta || !this.meta.mapped) return false;
        const actor = this.meta.get_compositor_private();
        return Boolean(actor && !actor.is_destroyed());
    }

    is_maximized() { return Boolean(this.meta.is_maximized()); }

    is_tilable(ext) {
        if (ext.contains_tag(this.entity, 1) || this.meta.minimized || this.meta.is_always_on_all_workspaces()) {
            return false;
        }
        if (this.meta.get_window_type() !== Meta.WindowType.NORMAL || is_screen_lock_window(this.meta)) return false;
        if (this.meta.is_override_redirect() || this.meta.get_transient_for() !== null) return false;
        if (this.meta.is_skip_taskbar() && !ext.settings.show_skip_taskbar()) return false;
        const wm_class = this.meta.get_wm_class(), wm_title = this.meta.get_title();
        if (wm_class === null && wm_title === null) return false;
        if (typeof wm_title === 'string' && (wm_title.startsWith('Desktop Icons ') || wm_title.includes('@!'))) return false;
        const gen = ext.conf.gen ?? 0;
        let cache = this._float_cache;
        if (!cache || cache.cls !== wm_class || cache.title !== wm_title || cache.gen !== gen) {
            cache = { cls: wm_class, title: wm_title, gen, val: ext.conf.window_shall_float(wm_class, wm_title) };
            this._float_cache = cache;
        }
        return cache.val ? ext.contains_tag(this.entity, 3) : true;
    }

    unmaximize() { this.meta.unmaximize(); }

    _clear_unblock_timer() {
        if (this._unblock_timer !== null) { GLib.source_remove(this._unblock_timer); this._unblock_timer = null; }
    }

    _schedule_unblock(ext, seq) {
        this._clear_unblock_timer();
        this._unblock_timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, UNBLOCK_MS, () => {
            this._unblock_timer = null;
            if (seq === this._move_seq) { this.target_rect = null; ext.size_signals_unblock(this); }
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._unblock_timer, '[tile] move-unblock');
    }

    move(ext, rect, on_complete) {
        if (this._unmanaged || !this.meta?.mapped || !this.actor_exists() || this.meta.is_fullscreen()) {
            this._clear_unblock_timer(); ext.size_signals_unblock(this);
            if (on_complete) on_complete();
            return;
        }
        const clone = Rectangle.from_meta(rect);
        const mtk_rect = new Mtk.Rectangle({
            x: Math.round(clone.x), y: Math.round(clone.y),
            width: Math.max(1, Math.round(clone.width)), height: Math.max(1, Math.round(clone.height)),
        });
        let target_mon = global.display.get_monitor_index_for_rect(mtk_rect);
        if (target_mon < 0) target_mon = this.meta.get_monitor();
        const work_area = ext.monitor_work_area(target_mon);
        if (work_area) clone.clamp(work_area);
        const x = Math.round(clone.x), y = Math.round(clone.y);
        const w = Math.max(1, Math.round(clone.width)), h = Math.max(1, Math.round(clone.height));
        const cur = this.meta.get_frame_rect(), last = this._last_requested_rect;
        const same_cur = cur.x === x && cur.y === y && cur.width === w && cur.height === h;
        const same_req = Boolean(last && last.x === x && last.y === y && last.w === w &&
            last.h === h && last.mon === target_mon);
        if (!this._pending_move && target_mon === this.meta.get_monitor() && !this.is_maximized() && (same_cur || same_req)) {
            if (this._unblock_timer === null) ext.size_signals_unblock(this);
            if (on_complete) on_complete();
            return;
        }
        const seq = (this._move_seq = (this._move_seq || 0) + 1);
        this._clear_unblock_timer();
        this._pending_move = true;
        this.target_rect = new Rectangle([x, y, w, h]);
        this.hide_border();
        ext.size_signals_block(this);
        if (target_mon !== this.meta.get_monitor()) {
            ext.monitors.insert(this.entity, [target_mon, this.workspace_id()]);
            this.meta.move_to_monitor(target_mon);
        }
        if (this.is_maximized()) this.unmaximize();
        ext.register_fn(() => {
            if (seq !== this._move_seq) { if (on_complete) on_complete(); return; }
            this._pending_move = false;
            if (this._unmanaged || !this.meta?.mapped || !this.actor_exists() || this.meta.is_fullscreen()) {
                ext.size_signals_unblock(this);
                if (on_complete) on_complete();
                return;
            }
            try {
                this.meta.get_compositor_private()?.remove_all_transitions();
                this._last_requested_rect = { x, y, w, h, mon: this.meta.get_monitor() };
                this.meta.move_resize_frame(true, x, y, w, h);
                ext.monitors.insert(this.entity, [this.meta.get_monitor(), this.workspace_id()]);
                if (on_complete) on_complete();
                this.show_border(ext);
            } finally {
                this._schedule_unblock(ext, seq);
            }
        });
    }

    name() { return this.meta.get_wm_class() || 'Application'; }
    rect() { return Rectangle.from_meta(this.meta.get_frame_rect()); }
    title() { return this.meta.get_title() || this.meta.get_wm_class() || ''; }
    workspace_id() { const ws = this.meta.get_workspace(); return ws ? ws.index() : 0; }
    hide_border() { if (this.ext.window_border?.win === this) this.ext.window_border.hide(); }
    show_border(ext = this.ext) { if (!this.grab && ext.focus_window() === this) ext.window_border?.show(this); }
    update_border_layout() {
        if (this.grab) return;
        if (this.ext.focus_window() === this) this.ext.window_border?.show(this);
        else this.hide_border();
    }

    window_changed() {
        if (this._unmanaged || this.meta.minimized) { this.target_rect = null; return; }
        const r = this.rect(), t = this.target_rect;
        if (t && Math.abs(r.x - t.x) <= 4 && Math.abs(r.y - t.y) <= 4 &&
            Math.abs(r.width - t.width) <= 4 && Math.abs(r.height - t.height) <= 4) {
            this.target_rect = null;
            if (!this.grab) this.update_border_layout();
            return;
        }
        this.target_rect = null;
        const mon = this.meta.get_monitor(), prev_mon = this.ext.monitors.get(this.entity)?.[0];
        const mon_moved = prev_mon !== undefined && mon !== prev_mon && !this.grab;
        if (mon_moved) {
            this._last_requested_rect = null;
            this.ext.monitors.insert(this.entity, [mon, this.workspace_id()]);
            if (this.ext.auto_tiler && this.is_tilable(this.ext)) {
                this.ext.auto_tiler.detach_window(this.ext, this.entity);
                this.ext.auto_tiler.auto_tile(this.ext, this, false);
                this.ext.show_border_on_focused();
                return;
            }
        }
        this.ext.on_window_changed(this);
        if (mon_moved) this.ext.show_border_on_focused();
        else if (!this.grab) this.update_border_layout();
    }

    workspace_changed() {
        if (this._unmanaged) return;
        const mon = this.meta.get_monitor();
        const nw = this.ext.should_ignore_workspace(mon) ? 0 : this.workspace_id();
        if (nw !== this.known_workspace) {
            this.known_workspace = nw;
            this._last_requested_rect = null;
            this.ext.monitors.insert(this.entity, [mon, nw]);
            if (this.ext.auto_tiler && !this.meta.minimized && this.is_tilable(this.ext)) {
                this.ext.auto_tiler.auto_tile(this.ext, this, false);
            }
        }
        if (!this.meta.minimized) this.ext.register_fn(() => this.ext.show_border_on_focused());
    }

    wm_class_changed() {
        if (this._unmanaged || !this.ext.auto_tiler || this.meta.minimized) return;
        const tilable = this.is_tilable(this.ext);
        if (!tilable) this.ext.auto_tiler.detach_window(this.ext, this.entity);
        else if (!this.ext.auto_tiler.attached.contains(this.entity) && !this.awaiting_first_restack) {
            this.ext.auto_tiler.auto_tile(this.ext, this, false);
        }
        this.ext.register_fn(() => this.ext.show_border_on_focused());
    }

    destroy() {
        this._unmanaged = true;
        this._clear_unblock_timer();
        if (this.meta) for (const sig of this.window_signals) {
            try { this.meta.disconnect(sig); } catch (_e) { /* disposed meta */ }
        }
        Object.assign(this, { window_signals: [], _last_requested_rect: null, target_rect: null, _float_cache: null });
        this.hide_border();
    }
}
