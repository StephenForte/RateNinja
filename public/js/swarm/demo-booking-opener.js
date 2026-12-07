let openDemoBookingRequests = null;

export function setDemoBookingOpener(open) {
    openDemoBookingRequests = typeof open === 'function' ? open : null;
}

export function notifyDemoBookingRequests(control) {
    if (typeof openDemoBookingRequests === 'function') openDemoBookingRequests(control);
}
