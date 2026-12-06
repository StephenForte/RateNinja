import { oauthNextFromSearch } from './oauth-next.js';

export const SWARM_DEMO_PATH = '/swarm/demo';

function barePath(pathname) {
    if (typeof pathname !== 'string' || pathname.length === 0) return '/';
    return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

// Presence only. The value is never read and never copied into a URL.
export function hasAgentSwarmFlag(search) {
    const query = typeof search === 'string' ? search : '';
    return new URLSearchParams(query).has('agentswarm');
}

export function flagApplies(pathname) {
    const path = barePath(pathname);
    return path === '/' || path === '/index.html' || path === '/login';
}

// OAuth next wins. Otherwise the flag on the app root or the login page
// becomes the fixed login query, never the caller's value.
export function loginLocation(pathname, search) {
    const next = oauthNextFromSearch(search);
    if (next) return `/login?next=${encodeURIComponent(next)}`;
    if (flagApplies(pathname) && hasAgentSwarmFlag(search)) return '/login?agentswarm';
    return '/login';
}

// Where password sign-in, the authenticator step, and an existing session go.
export function postLoginPath(search) {
    const next = oauthNextFromSearch(search);
    if (next) return next;
    if (hasAgentSwarmFlag(search)) return SWARM_DEMO_PATH;
    return '/';
}

// Signed-in visit to the app root. Login itself is handled by login.js.
export function signedInDemoPath(pathname, search) {
    if (oauthNextFromSearch(search)) return null;
    const path = barePath(pathname);
    if ((path === '/' || path === '/index.html') && hasAgentSwarmFlag(search)) return SWARM_DEMO_PATH;
    return null;
}
