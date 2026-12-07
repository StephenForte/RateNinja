import { mount as mountRequests, unmount as unmountRequests } from '../rates/booking-requests.js';

let panel = null;
let opener = null;
let closeButton = null;
let onEscape = null;

function attached(node) {
    if (!node || typeof node.focus !== 'function') return false;
    if (typeof node.isConnected === 'boolean') return node.isConnected;
    return Boolean(node.parent || node.parentNode);
}

function focusRestored(restore) {
    if (attached(restore)) {
        restore.focus();
        return;
    }
    if (restore && restore.id === 'bookingBell') {
        const bell = document.getElementById('bookingBell');
        if (attached(bell)) bell.focus();
        return;
    }
    const place = restore && typeof restore.getAttribute === 'function'
        ? restore.getAttribute('data-demo-booking')
        : '';
    const root = document.getElementById('app') || document.body;
    if (!root || typeof root.querySelectorAll !== 'function') return;
    let fallback = null;
    for (const link of root.querySelectorAll('a[data-demo-booking]')) {
        if (!attached(link)) continue;
        if (place && link.getAttribute('data-demo-booking') === place) {
            link.focus();
            return;
        }
        if (!fallback) fallback = link;
    }
    if (fallback) fallback.focus();
}

function focusClose() {
    if (closeButton && typeof closeButton.focus === 'function') closeButton.focus();
}

export function openDemoBookings(control) {
    if (panel) {
        if (control && typeof control.focus === 'function') opener = control;
        focusClose();
        return;
    }
    opener = control && typeof control.focus === 'function' ? control : null;
    panel = document.createElement('div');
    panel.className = 'swarm-demo-bookings';
    const dialog = document.createElement('div');
    dialog.className = 'swarm-demo-bookings-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', 'Booking requests');
    const bar = document.createElement('div');
    bar.className = 'swarm-demo-bookings-bar';
    closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'agent-button swarm-demo-bookings-close';
    closeButton.textContent = 'Close';
    closeButton.addEventListener('click', () => closeDemoBookings());
    bar.append(closeButton);
    const body = document.createElement('div');
    body.className = 'swarm-demo-bookings-body';
    dialog.append(bar, body);
    panel.append(dialog);
    const root = document.getElementById('app');
    (root || document.body).append(panel);
    onEscape = event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        closeDemoBookings();
    };
    document.addEventListener('keydown', onEscape);
    focusClose();
    return mountRequests(body, { explorerLinkTarget: '_blank' });
}

export function closeDemoBookings({ restoreFocus = true } = {}) {
    if (!panel) return;
    const restore = opener;
    if (onEscape) document.removeEventListener('keydown', onEscape);
    onEscape = null;
    unmountRequests();
    panel.remove();
    panel = null;
    opener = null;
    closeButton = null;
    if (restoreFocus && restore) focusRestored(restore);
}
