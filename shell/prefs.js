// SPDX-License-Identifier: GPL-3.0-or-later
// Multi-tab GTK4 / Libadwaita preferences UI for Tile tiling modes, borders, and shortcuts.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gtk from 'gi://Gtk';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import { FocusPosition } from '../core/engine/geom/focus.js';
import { format_rgba, parse_rgba } from './ui/settings/color.js';
import { ExtensionSettings } from './ui/settings/gsettings.js';
import { LOG_LEVELS } from '../core/engine/ecs/events.js';
import {
    BORDER_PRESETS, build_about_page, build_reset_group, build_shortcuts_page, make_combo_row,
    make_spin_row, make_style_sync_row, make_switch_row,
} from './ui/settings/prefs_pages.js';

function bind_sync(ext_settings, keys, sync_fn, signals) {
    for (const k of keys) signals.push([ext_settings, ext_settings.connect(`changed::${k}`, sync_fn)]);
}

function add_rows(container, builder, defs) {
    const add = typeof container.add_row === 'function' ? (r) => container.add_row(r) : (r) => container.add(r);
    const out = {};
    for (const [key, ...args] of defs) {
        const [row, widget] = builder(...args);
        add(row);
        out[key] = widget;
    }
    return out;
}

function build_mode_group(settings) {
    const group = new Adw.PreferencesGroup({ title: 'Tiling Mode &amp; Behavior' });
    const mode_labels = ['Grid (2D BSP)', 'Strip (Scrolling Columns)', 'Float (Floating & Snap)'];
    const mode_ids = ['grid', 'strip', 'float'];
    const [mode_row, mode_combo] = make_combo_row(
        'Default Tiling Mode', 'Left-click top-bar icon or press Super+Y to cycle',
        mode_labels, Math.max(0, mode_ids.indexOf(settings.tiling_mode())),
        (idx) => { if (idx >= 0 && idx < mode_ids.length) settings.set_tiling_mode(mode_ids[idx]); },
    );
    group.add(mode_row);
    const sws = add_rows(group, make_switch_row, [
        ['tile_sw', 'Tile Windows by Default', 'Automatically tile newly opened windows',
            settings.tile_by_default(), (v) => settings.set_tile_by_default(v)],
        ['sc_sw', 'Enable Keyboard Shortcuts', 'Master toggle for all Tile shortcuts',
            settings.enable_shortcuts(), (v) => settings.set_enable_shortcuts(v)],
        ['sg_sw', 'Smart Gaps', 'Hide outer gaps when only one window is visible',
            settings.smart_gaps(), (v) => settings.set_smart_gaps(v)],
        ['st_sw', 'Mouse-Driven Stacking', 'Drop windows onto stack headers with the mouse',
            settings.stacking_with_mouse(), (v) => settings.set_stacking_with_mouse(v)],
    ]);
    return { group, mode_ids, mode_combo, ...sws };
}

function build_focus_group(settings) {
    const group = new Adw.PreferencesGroup({ title: 'Pointer &amp; Focus' });
    const focus_positions = [FocusPosition.TopLeft, FocusPosition.TopRight,
        FocusPosition.BottomLeft, FocusPosition.BottomRight, FocusPosition.Center];
    const [fl_row, fl_combo] = make_combo_row(
        'Focus Cursor Position', 'Anchor point when warping pointer to the active window',
        focus_positions, settings.mouse_cursor_focus_location(),
        (idx) => { if (idx >= 0) settings.set_mouse_cursor_focus_location(idx); },
    );
    const sws = add_rows(group, make_switch_row, [
        ['ffm_sw', 'Focus Follows Mouse', 'Focus windows when the pointer enters them',
            settings.focus_follows_mouse(), (v) => settings.set_focus_follows_mouse(v)],
        ['mcf_sw', 'Pointer Follows Active Window', 'Warp cursor to the focused window on keyboard navigation',
            settings.mouse_cursor_follow(), (v) => {
                settings.set_mouse_cursor_follow(v);
                fl_row.set_sensitive(v);
            }],
    ]);
    fl_row.set_sensitive(settings.mouse_cursor_follow());
    group.add(fl_row);
    return { group, ...sws, fl_combo };
}

function build_advanced_group(settings) {
    const group = new Adw.PreferencesGroup();
    const expander = new Adw.ExpanderRow({
        title: 'Advanced',
        subtitle: 'Window width cap, grid snap, skip-taskbar windows, and logging',
        expanded: false,
    });
    const [mw_row, mw_spin] = make_spin_row('Max Window Width (px)', 'Maximum tiled window width (0 = unlimited)',
        settings.max_window_width(), 0, 7680, 64, (v) => settings.set_max_window_width(v));
    expander.add_row(mw_row);
    const sws = add_rows(expander, make_switch_row, [
        ['sn_sw', 'Snap to Grid', 'Snap floating windows to grid in adjustment mode',
            settings.snap_to_grid(), (v) => settings.set_snap_to_grid(v)],
        ['sk_sw', 'Tile Skip-Taskbar Windows', 'Include windows that set the skip-taskbar hint',
            settings.show_skip_taskbar(), (v) => settings.set_show_skip_taskbar(v)],
    ]);
    const log_entries = Object.entries(LOG_LEVELS);
    const [ll_row, ll_combo] = make_combo_row('Diagnostic Log Level', 'Verbosity for GNOME Shell journal logs',
        log_entries.map(([k]) => k),
        Math.max(0, log_entries.findIndex(([, v]) => v === settings.log_level())),
        (idx) => { if (idx >= 0) settings.set_log_level(log_entries[idx][1]); });
    expander.add_row(ll_row);
    group.add(expander);
    return { group, mw_spin, ...sws, ll_combo };
}

function build_tiling_page(ext_settings, settings, signals) {
    const page = new Adw.PreferencesPage({ title: 'Tiling', icon_name: 'view-grid-symbolic' });
    const mode = build_mode_group(settings), focus = build_focus_group(settings), adv = build_advanced_group(settings);
    for (const group of [mode.group, focus.group, adv.group, build_reset_group(settings)]) page.add(group);
    const sync_tiling = () => {
        for (const [sw, get] of [
            [mode.tile_sw, () => settings.tile_by_default()], [mode.sc_sw, () => settings.enable_shortcuts()],
            [mode.sg_sw, () => settings.smart_gaps()], [mode.st_sw, () => settings.stacking_with_mouse()],
            [focus.ffm_sw, () => settings.focus_follows_mouse()], [focus.mcf_sw, () => settings.mouse_cursor_follow()],
            [adv.sn_sw, () => settings.snap_to_grid()], [adv.sk_sw, () => settings.show_skip_taskbar()],
        ]) if (sw.active !== get()) sw.active = get();
        const mcf = settings.mouse_cursor_follow();
        if (focus.fl_combo.sensitive !== mcf) focus.fl_combo.set_sensitive(mcf);
        const log_vals = Object.values(LOG_LEVELS);
        for (const [cb, get] of [
            [mode.mode_combo, () => Math.max(0, mode.mode_ids.indexOf(settings.tiling_mode()))],
            [focus.fl_combo, () => settings.mouse_cursor_focus_location()],
            [adv.ll_combo, () => Math.max(0, log_vals.indexOf(settings.log_level()))],
        ]) if (cb.selected !== get()) cb.selected = get();
        const mw = settings.max_window_width();
        if (adv.mw_spin.get_value_as_int() !== mw) adv.mw_spin.set_value(mw);
    };
    bind_sync(ext_settings, ['tiling-mode', 'tile-by-default', 'enable-shortcuts', 'smart-gaps',
        'snap-to-grid', 'stacking-with-mouse', 'show-skip-taskbar', 'max-window-width',
        'mouse-cursor-follow', 'mouse-cursor-focus-location', 'log-level'], sync_tiling, signals);
    if (settings.wm) signals.push([settings.wm, settings.wm.connect('changed::focus-mode', sync_tiling)]);
    return page;
}

// The index of the border preset that renders to the given CSS colour, or -1.
function match_preset(color) {
    return BORDER_PRESETS.findIndex(([, c]) => format_rgba(parse_rgba(c)) === color);
}

function build_color_rows(expander, settings, reset_sync) {
    const color_row = new Adw.ActionRow({ title: 'Active Border Color', subtitle: 'Custom RGBA border color' });
    const rgba = new Gdk.RGBA();
    if (!rgba.parse(settings.hint_color_rgba())) rgba.parse('rgb(255,0,0)');
    const color_btn = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({ with_alpha: true }), rgba, valign: Gtk.Align.CENTER,
    });
    color_btn.connect('notify::rgba', () => {
        const picked = color_btn.get_rgba();
        if (picked) settings.set_hint_color_rgba(picked.to_string());
        reset_sync();
    });
    color_row.add_suffix(color_btn);
    color_row.activatable_widget = color_btn;
    expander.add_row(color_row);
    const preset_labels = [...BORDER_PRESETS.map(([label]) => label), 'Custom Color'];
    const init_idx = match_preset(settings.hint_color_rgba());
    const [preset_row, preset_combo] = make_combo_row(
        'Quick Color Presets', 'One-click border color presets',
        preset_labels, init_idx >= 0 ? init_idx : BORDER_PRESETS.length, (idx) => {
            if (idx < 0 || idx >= BORDER_PRESETS.length) return;
            const css_color = BORDER_PRESETS[idx][1], next_rgba = new Gdk.RGBA();
            settings.set_hint_color_rgba(css_color);
            if (next_rgba.parse(css_color)) color_btn.set_rgba(next_rgba);
            reset_sync();
        });
    expander.add_row(preset_row);
    return { color_btn, preset_combo };
}

function build_border_group(settings) {
    const group = new Adw.PreferencesGroup();
    const enabled = settings.active_hint();
    const expander = new Adw.ExpanderRow({
        title: 'Active Window Border', subtitle: 'Highlight the focused window',
        show_enable_switch: true, enable_expansion: enabled, expanded: enabled,
    });
    expander.connect('notify::enable-expansion', () => settings.set_active_hint(expander.enable_expansion));
    const [sync_row, sync_btn] = make_style_sync_row(settings);
    const reset_sync = () => sync_btn.set_label('Sync Suite Style');
    const [smart_row, smart_sw] = make_switch_row('Smart Focus Border',
        'Hide border when only one visible tiled window is on the monitor',
        settings.smart_border(), (v) => settings.set_smart_border(v));
    expander.add_row(smart_row);
    const { color_btn, preset_combo } = build_color_rows(expander, settings, reset_sync);
    const spins = add_rows(expander, make_spin_row, [
        ['size_spin', 'Border Width (px)', 'Border thickness (1–16 px)',
            settings.active_hint_size(), 1, 16, 1, (v) => (settings.set_active_hint_size(v), reset_sync())],
        ['rad_spin', 'Border Corner Radius (px)', 'Corner rounding (0–32 px)',
            settings.active_hint_border_radius(), 0, 32, 1,
            (v) => (settings.set_active_hint_border_radius(v), reset_sync())],
    ]);
    expander.add_row(sync_row);
    group.add(expander);
    return { group, expander, smart_sw, ...spins, color_btn, preset_combo };
}

function build_appearance_page(ext_settings, settings, signals) {
    const page = new Adw.PreferencesPage({ title: 'Appearance', icon_name: 'applications-graphics-symbolic' });
    const border = build_border_group(settings), gap_group = new Adw.PreferencesGroup({ title: 'Workspace Gaps' });
    const gaps = add_rows(gap_group, make_spin_row, [
        ['in_spin', 'Inner Gap (px)', 'Space between tiled windows (0–64 px)',
            settings.gap_inner(), 0, 64, 2, (v) => settings.set_gap_inner(v)],
        ['out_spin', 'Outer Gap (px)', 'Space around monitor edges (0–64 px)',
            settings.gap_outer(), 0, 64, 2, (v) => settings.set_gap_outer(v)],
    ]);
    page.add(border.group);
    page.add(gap_group);
    const sync_ui = () => {
        const hint_on = settings.active_hint();
        if (border.expander.enable_expansion !== hint_on) {
            border.expander.enable_expansion = hint_on;
            border.expander.expanded = hint_on;
        }
        if (border.smart_sw.active !== settings.smart_border()) border.smart_sw.active = settings.smart_border();
        for (const [sp, get] of [[border.size_spin, () => settings.active_hint_size()],
            [border.rad_spin, () => settings.active_hint_border_radius()],
            [gaps.in_spin, () => settings.gap_inner()], [gaps.out_spin, () => settings.gap_outer()]]) {
            if (sp.get_value_as_int() !== get()) sp.set_value(get());
        }
        const next_color = settings.hint_color_rgba(), next_rgba = new Gdk.RGBA();
        if (next_rgba.parse(next_color) && !border.color_btn.get_rgba().equal(next_rgba)) border.color_btn.set_rgba(next_rgba);
        const next_idx = match_preset(next_color), target_idx = next_idx >= 0 ? next_idx : BORDER_PRESETS.length;
        if (border.preset_combo.selected !== target_idx) border.preset_combo.selected = target_idx;
    };
    bind_sync(ext_settings, ['active-hint', 'smart-border', 'active-hint-size', 'active-hint-border-radius',
        'gap-inner', 'gap-outer', 'hint-color-rgba'], sync_ui, signals);
    return page;
}

export default class TilePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const ext_settings = this.getSettings(), settings = new ExtensionSettings(ext_settings), signals = [];
        window.set_default_size(760, 680);
        for (const page of [build_tiling_page(ext_settings, settings, signals),
            build_appearance_page(ext_settings, settings, signals),
            build_shortcuts_page(), build_about_page(this.metadata?.['version-name'])]) window.add(page);
        const cleanup = () => {
            for (const [obj, sig] of signals) obj.disconnect(sig);
            signals.length = 0;
            settings.destroy();
        };
        window.connect('close-request', () => {
            cleanup();
            return false;
        });
        window.connect('destroy', cleanup);
    }
}
