import { mount as mountRequests, unmount as unmountRequests } from '../rates/booking-requests.js';

let panel = null;
let opener = null;
let closeButton = null;
let onEscape = null;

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
    if (restoreFocus && restore) restore.focus();
}
