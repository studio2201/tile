// SPDX-License-Identifier: GPL-3.0-or-later
// BSP tree detachment, parent/sibling reassignment, and interactive fork boundary resizing.

import * as Ecs from '../ecs/world.js';
import { Movement } from '../geom/focus.js';
import * as log from '../../engine/ecs/events.js';
import * as Node from './node.js';

const { DOWN, UP, LEFT, RIGHT } = Movement;
const MAX_PARENT_DEPTH = 64;

function collapse_fork(forest, fork_entity, fork, parent, surv, depth = 0) {
    if (depth >= MAX_PARENT_DEPTH) return null;
    if (!surv) {
        forest.delete_entity(fork_entity);
        if (!parent) return null;
        const pf = forest.forks.get(parent);
        if (!pf) return null;
        const ps = pf.left.is_fork(fork_entity) ? pf.right : (pf.right?.is_fork(fork_entity) ? pf.left : null);
        return collapse_fork(forest, parent, pf, forest.parents.get(parent), ps, depth + 1);
    }
    if (parent) {
        const pf = reassign_child_to_parent(forest, fork_entity, parent, surv);
        return pf ? [parent, pf] : null;
    }
    if (surv.inner.kind === Node.NodeKind.FORK) reassign_children_to_parent(forest, fork_entity, surv.inner.entity, fork);
    else [fork.left, fork.right] = [surv, null];
    return [fork_entity, fork];
}

export function detach_from_forest(forest, ext, fork_entity, window) {
    const fork = forest.forks.get(fork_entity);
    if (!fork) return null;
    let reflow_fork = null, stack_detach = false, stack_removed = false;
    const parent = forest.parents.get(fork_entity);
    const on_stack_branch = (branch, surv) => {
        reflow_fork = [fork_entity, fork];
        stack_detach = true;
        remove_from_stack(forest, ext, branch.inner, window, () => {
            stack_removed = true;
            reflow_fork = collapse_fork(forest, fork_entity, fork, parent, surv);
        });
    };
    if (fork.left.is_window(window)) {
        reflow_fork = collapse_fork(forest, fork_entity, fork, parent, fork.right);
        if (parent && fork.right && !reflow_fork) return null;
    } else if (fork.left.is_in_stack(window)) {
        on_stack_branch(fork.left, fork.right);
    } else if (fork.right?.is_window(window)) {
        reflow_fork = collapse_fork(forest, fork_entity, fork, parent, fork.left);
        if (parent && !reflow_fork) return null;
    } else if (fork.right?.is_in_stack(window)) {
        on_stack_branch(fork.right, fork.left);
    }
    ext.windows.with(window, (w) => {
        w.smart_gapped = false;
        if (stack_detach) w.stack = null;
    });
    forest.on_detach(window);
    if (reflow_fork && (!stack_detach || stack_removed)) {
        reflow_fork[1].rebalance_orientation();
        if (!reflow_fork[1].right) {
            reflow_fork[1].orientation_changed = false;
            reflow_fork[1].set_ratio(reflow_fork[1].length() / 2);
        }
    }
    return reflow_fork;
}

function reassign_sibling(forest, sibling, parent) {
    if (sibling.inner.kind === Node.NodeKind.FORK) forest.parents.insert(sibling.inner.entity, parent);
    else if (sibling.inner.kind === Node.NodeKind.WINDOW) forest.on_attach(parent, sibling.inner.entity);
    else if (sibling.inner.kind === Node.NodeKind.STACK) {
        for (const entity of sibling.inner.entities) forest.on_attach(parent, entity);
    }
}

function reassign_child_to_parent(forest, child_entity, parent_entity, branch) {
    const parent = forest.forks.get(parent_entity);
    if (parent) {
        if (parent.left.is_fork(child_entity)) parent.left = branch;
        else parent.right = branch;
        reassign_sibling(forest, branch, parent_entity);
        forest.delete_entity(child_entity);
    }
    return parent;
}

export function reassign_to_parent(forest, child, reassign) {
    const p = forest.parents.get(child.entity);
    if (!p) return null;
    const pfork = reassign_child_to_parent(forest, child.entity, p, reassign);
    if (!pfork) forest.delete_entity(child.entity);
    return pfork;
}

function reassign_children_to_parent(forest, parent_entity, child_entity, p_fork) {
    const c_fork = forest.forks.get(child_entity);
    if (!c_fork) {
        log.error(`Fork(${child_entity}) does not exist`);
        return;
    }
    p_fork.left = c_fork.left;
    p_fork.right = c_fork.right;
    p_fork.rebalance_orientation();
    p_fork.orientation_changed = false;
    p_fork.set_ratio(p_fork.length() / 2);
    reassign_sibling(forest, p_fork.left, parent_entity);
    if (p_fork.right) reassign_sibling(forest, p_fork.right, parent_entity);
    forest.delete_entity(child_entity);
}

function remove_from_stack(forest, ext, stack, window, on_last) {
    if (stack.entities.length === 1) {
        forest.stacks.remove(stack.idx)?.destroy();
        on_last();
    } else if (forest.stacks.get(stack.idx)) {
        Node.stack_remove(forest, stack, window);
    }
    const win = ext.windows.get(window);
    if (win) win.stack = null;
}

function readjust_fork_ratio(forest, ext, left_length, fork) {
    fork.set_ratio(left_length).measure(forest, ext, fork.area, forest.on_record());
}

export function resize_sibling(forest, ext, fork_e, fork_c, is_left, movement, crect, shrunk) {
    if (!fork_c.area || movement === Movement.NONE) return;
    if (movement === Movement.MOVED) {
        const base = is_left ? fork_c.area_of_left(ext) : fork_c.area_of_right(ext);
        const hm = crect.width === base.width ? 0 : (crect.x === base.x
            ? (crect.width > base.width ? Movement.GROW | RIGHT : Movement.SHRINK | LEFT)
            : (crect.width > base.width ? Movement.GROW | LEFT : Movement.SHRINK | RIGHT));
        const vm = crect.height === base.height ? 0 : (crect.y === base.y
            ? (crect.height > base.height ? Movement.GROW | DOWN : Movement.SHRINK | UP)
            : (crect.height > base.height ? Movement.GROW | UP : Movement.SHRINK | DOWN));
        if (!hm && !vm) { fork_c.measure(forest, ext, fork_c.area, forest.on_record()); return; }
        if (hm) resize_sibling(forest, ext, fork_e, fork_c, is_left, hm, crect, (hm & Movement.SHRINK) !== 0);
        if (vm) resize_sibling(forest, ext, fork_e, fork_c, is_left, vm, crect, (vm & Movement.SHRINK) !== 0);
        return;
    }
    const horiz = fork_c.is_horizontal();
    const perp = horiz ? (DOWN | UP) : (LEFT | RIGHT);
    const dir = horiz ? (shrunk ? LEFT : RIGHT) : (shrunk ? UP : DOWN);
    const len = horiz ? crect.width : crect.height;
    const total = horiz ? fork_c.area.width : fork_c.area.height;
    if ((movement & perp) !== 0 || Boolean(is_left) !== ((movement & dir) !== 0)) {
        resize_fork_in_forest(forest, ext, fork_e, crect, movement, shrunk);
    } else if (is_left) readjust_fork_ratio(forest, ext, len, fork_c);
    else readjust_fork_ratio(forest, ext, total - len, fork_c);
}

export function resize_fork_in_forest(forest, ext, child_e, crect, mov, shrunk) {
    let parent = forest.parents.get(child_e);
    let child = forest.forks.get(child_e);
    if (!parent) {
        child?.measure(forest, ext, child.area, forest.on_record());
        return;
    }
    const src_node = child;
    if (!src_node) return;
    let is_left = false, matched = false, depth = 0;
    while (parent !== null && depth < MAX_PARENT_DEPTH) {
        depth += 1;
        child = forest.forks.get(parent);
        if (!child) break;
        is_left = child.left.is_fork(child_e);
        if (child.area.contains(crect)) {
            let hit = false;
            if ((mov & UP) !== 0) hit = shrunk
                ? child.area.y + child.area.height > src_node.area.y + src_node.area.height
                : !child.is_horizontal() && !is_left;
            else if ((mov & DOWN) !== 0) hit = shrunk ? child.area.y < src_node.area.y : !child.is_horizontal() && is_left;
            else if ((mov & LEFT) !== 0) hit = shrunk
                ? child.area.x + child.area.width > src_node.area.x + src_node.area.width
                : child.is_horizontal() && !is_left;
            else if ((mov & RIGHT) !== 0) hit = shrunk ? child.area.x < src_node.area.x : child.is_horizontal() && is_left;
            if (hit && (matched = true)) break;
        }
        child_e = parent;
        parent = forest.parents.get(child_e);
    }
    if (!matched || !child) return;
    const length = child.is_horizontal()
        ? (is_left ? crect.x + crect.width - child.area.x : crect.x - child.area.x)
        : (is_left ? crect.y + crect.height - child.area.y : Math.max(32, Math.round(crect.y - child.area.y)));
    child.set_ratio(length).measure(forest, ext, child.area, forest.on_record());
}

function find_leaves(forest, fork_e, area, out, depth = 0) {
    const fk = forest.forks.get(fork_e);
    if (!fk || depth >= MAX_PARENT_DEPTH) return;
    const len = Math.max(1, fk.length_left), h = fk.is_horizontal();
    const parts = !fk.right ? [[fk.left, area]] : [
        [fk.left, h ? { x: area.x, y: area.y, width: len, height: area.height }
            : { x: area.x, y: area.y, width: area.width, height: len }],
        [fk.right, h ? { x: area.x + len, y: area.y, width: Math.max(1, area.width - len), height: area.height }
            : { x: area.x, y: area.y + len, width: area.width, height: Math.max(1, area.height - len) }],
    ];
    for (const [branch, b_area] of parts) {
        if (branch.inner.kind === Node.NodeKind.FORK) find_leaves(forest, branch.inner.entity, b_area, out, depth + 1);
        else out.push({ fork: fk, branch, area: b_area });
    }
}

function set_leaf_entity(forest, leaf, pos, ent) {
    const inner = leaf.branch.inner;
    if (inner.kind === Node.NodeKind.WINDOW) inner.entity = ent;
    else {
        inner.entities[pos] = ent;
        const st = forest.stacks.get(inner.idx);
        if (st) st.active = ent;
    }
}

export function promote_to_master(forest, win) {
    const win_ent = win?.entity ?? win;
    if (!forest || !win_ent) return false;
    let leaves = null, win_leaf = null;
    for (const tl_e of forest.toplevel.values()) {
        const tl_fk = forest.forks.get(tl_e);
        if (!tl_fk?.area) continue;
        const cur = [];
        find_leaves(forest, tl_e, tl_fk.area, cur);
        const hit = cur.find((lf) => lf.branch.is_window(win_ent) || lf.branch.is_in_stack(win_ent));
        if (hit && ((leaves = cur), (win_leaf = hit))) break;
    }
    if (!leaves || !win_leaf) return false;
    let master = null, best_area = -1;
    for (const lf of leaves) {
        const a = lf.area.width * lf.area.height;
        if (!master || a > best_area || (a === best_area &&
            (lf.area.y < master.area.y || (lf.area.y === master.area.y && lf.area.x < master.area.x)))) {
            [master, best_area] = [lf, a];
        }
    }
    if (!master || master === win_leaf) return false;
    const m_in = master.branch.inner, w_in = win_leaf.branch.inner;
    const m_pos = m_in.kind === Node.NodeKind.STACK
        ? (Node.stack_find(m_in, forest.stacks.get(m_in.idx)?.active ?? m_in.entities[0]) ?? 0) : -1;
    const m_ent = m_in.kind === Node.NodeKind.WINDOW ? m_in.entity : m_in.entities[m_pos];
    const w_pos = w_in.kind === Node.NodeKind.STACK ? Node.stack_find(w_in, win_ent) : -1;
    if (!m_ent || Ecs.entity_eq(win_ent, m_ent) || (w_in.kind === Node.NodeKind.STACK && w_pos === null)) return false;
    set_leaf_entity(forest, win_leaf, w_pos, m_ent);
    set_leaf_entity(forest, master, m_pos, win_ent);
    forest.on_attach(win_leaf.fork.entity, m_ent);
    forest.on_attach(master.fork.entity, win_ent);
    return true;
}
