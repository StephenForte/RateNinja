import { clearCsrf, rememberCsrf, request, showLoginPage } from './api.js';
import { adminSectionNeedsCompany, companyIndicator, contextFromPayload, permissionsFromUser } from './permissions.js';
import { signedInDemoPath, SWARM_DEMO_PATH } from './demo-entry.js';
import { notifyDemoBookingRequests } from './swarm/demo-booking-opener.js';
import { oauthNextFromSearch } from './oauth-next.js';
import { isClientRoute, resolveRoute } from './router.js';
import { menuFor } from './menu.js';
import { mountPlaceholder } from './placeholder.js';
import { showRates } from './rates/browse.js';
import { refreshBookingNotifications, startBookingNotifications, stopBookingNotifications } from './booking-notifications.js';
import { mount as mountPasswordRequired, unmount as unmountPasswordRequired } from './password-required.js';

const ICONS = {
    rates: 'fa-ship',
    'managed-agents': 'fa-list-check',
    'booking-requests': 'fa-bell',
    account: 'fa-user-circle',
    security: 'fa-shield-alt',
    preferences: 'fa-cog',
    'connected-apps': 'fa-link',
    users: 'fa-user-lock',
    companies: 'fa-building',
    customers: 'fa-percent',
    data: 'fa-database',
    'pull-forward': 'fa-forward',
    imports: 'fa-file-import',
    integrations: 'fa-book',
    'oauth-clients': 'fa-key'
};

let user = null;
let permissions = permissionsFromUser(null);
let companies = [];
let applyingSelection = false;
let activeSection = null;
let sectionBlocked = false;
let activeUnmount = null;
let renderGeneration = 0;
let passwordGateMounted = false;

const app = () => document.getElementById('app');
const menuButton = () => document.getElementById('menuButton');
const menu = () => document.getElementById('appMenu');

export async function boot() {
    bindShell();
    try {
        const payload = await request('/api/session', { allowUnauthenticated: true });
        rememberAuth(payload);
        if (user?.mustChangePassword) {
            stopBookingNotifications();
            app().hidden = false;
            await renderPasswordGate();
            return;
        }
        if (followOauthNext()) return;
        if (followSwarmDemo()) return;
        permissions = permissionsFromUser(user);
        if (permissions.systemAdmin && !(permissions.companyContext && permissions.companyContext.id)) {
            try {
                const contextPayload = await request('/api/admin/context');
                const companyContext = contextFromPayload(contextPayload);
                if (companyContext) permissions = { ...permissions, companyContext };
            } catch (error) {
                if (error.status === 401) return;
            }
        }
        if (permissions.systemAdmin) {
            try {
                companies = companyList(await request('/api/admin/context/companies'));
            } catch (error) {
                if (error.status === 401) return;
                companies = [];
            }
        }
        app().hidden = false;
        renderMenu();
        renderIndicator();
        startBookingNotifications();
        await renderRoute();
    } catch {
        showLoginPage();
    }
}

function rememberAuth(payload) {
    rememberCsrf(payload?.csrfToken);
    user = payload?.user || null;
}

function followOauthNext() {
    const next = oauthNextFromSearch(location.search);
    if (!next) return false;
    location.replace(next);
    return true;
}

function followSwarmDemo() {
    const target = signedInDemoPath(location.pathname, location.search);
    if (!target) return false;
    location.replace(target);
    return true;
}

export function swarmDemoFallback(outcome) {
    if (outcome && outcome.unavailable === true) return '/rates';
    return '';
}

function onSwarmDemo() {
    const path = typeof location.pathname === 'string' ? location.pathname : '';
    const bare = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
    return bare === SWARM_DEMO_PATH;
}

function applyDemoChrome(on) {
    const root = app();
    if (root && root.classList) root.classList.toggle('swarm-demo', on === true);
    const button = menuButton();
    if (button) button.hidden = on === true;
    if (on === true) {
        setMenuOpen(false);
        const tabs = document.getElementById('ratesTabs');
        if (tabs) tabs.hidden = true;
    }
}

function bindShell() {
    const button = menuButton();
    const nav = menu();
    document.getElementById('logoutBtn').addEventListener('click', logout);
    button.addEventListener('click', event => {
        event.stopPropagation();
        setMenuOpen(nav.hidden);
    });
    button.addEventListener('keydown', event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (nav.hidden) setMenuOpen(true);
            focusItem(event.key === 'ArrowUp' ? -1 : 0);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            setMenuOpen(false);
        }
    });
    nav.addEventListener('keydown', event => {
        const items = menuItems();
        const index = items.indexOf(document.activeElement);
        if (event.key === 'Escape') {
            event.preventDefault();
            setMenuOpen(false);
            button.focus();
            return;
        }
        if (!items.length) return;
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            items[(index + 1 + items.length) % items.length].focus();
        } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            items[(index - 1 + items.length) % items.length].focus();
        } else if (event.key === 'Home') {
            event.preventDefault();
            items[0].focus();
        } else if (event.key === 'End') {
            event.preventDefault();
            items[items.length - 1].focus();
        }
    });
    document.addEventListener('click', event => {
        const link = event.target.closest && event.target.closest('a[href]');
        if (link && !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
            const href = link.getAttribute('href');
            if (href && href.startsWith('/')) {
                const url = new URL(href, location.origin);
                if (url.origin === location.origin && isClientRoute(url.pathname)) {
                    event.preventDefault();
                    navigate(url.pathname);
                    return;
                }
            }
        }
        if (!nav.hidden && !nav.contains(event.target) && !button.contains(event.target)) {
            setMenuOpen(false);
        }
    });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !nav.hidden && document.activeElement !== button && !nav.contains(document.activeElement)) {
            setMenuOpen(false);
            button.focus();
        }
    });
    window.addEventListener('popstate', () => {
        renderRoute();
    });
    document.getElementById('notFoundHome').addEventListener('click', () => navigate('/rates'));
    document.getElementById('deniedHome').addEventListener('click', () => navigate('/rates'));
    document.getElementById('companyContextSelect').addEventListener('change', selectCompany);
    document.getElementById('bookingBell').addEventListener('click', event => {
        if (location.pathname === '/profile/booking-requests') {
            event.preventDefault();
            renderRoute({ remount: true });
            return;
        }
        if (!onSwarmDemo()) return;
        event.preventDefault();
        notifyDemoBookingRequests(event.currentTarget);
    });
}

function menuItems() {
    return [...menu().querySelectorAll('[role="menuitem"]')];
}

function focusItem(index) {
    const items = menuItems();
    if (!items.length) return;
    const next = index < 0 ? items.length - 1 : index;
    items[next].focus();
}

function setMenuOpen(open) {
    const nav = menu();
    const button = menuButton();
    nav.hidden = !open;
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
    button.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
}

function renderMenu() {
    const nav = menu();
    nav.replaceChildren();
    let group = '';
    for (const item of menuFor(permissions)) {
        if (item.group !== group) {
            const label = document.createElement('div');
            label.className = 'menu-group-label';
            label.setAttribute('role', 'presentation');
            label.textContent = item.group;
            nav.append(label);
            group = item.group;
        }
        const link = document.createElement('a');
        link.className = 'menu-item';
        link.href = item.path;
        link.setAttribute('role', 'menuitem');
        const icon = document.createElement('i');
        icon.className = `fas ${ICONS[item.id] || 'fa-circle'}`;
        icon.setAttribute('aria-hidden', 'true');
        link.append(icon, document.createTextNode(` ${item.label}`));
        nav.append(link);
    }
}

function companyList(payload) {
    const rows = payload && Array.isArray(payload.companies) ? payload.companies : [];
    return rows.filter(company => company && typeof company.id === 'string' && company.id);
}

function renderIndicator() {
    const node = document.getElementById('companyContext');
    const select = document.getElementById('companyContextSelect');
    const error = document.getElementById('companyContextError');
    const indicator = companyIndicator(permissions);
    node.hidden = !indicator.visible;
    if (!indicator.visible) return;
    select.setAttribute('aria-label', indicator.text);
    applyingSelection = true;
    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Select a company';
    select.append(placeholder);
    const selectedId = permissions.companyContext && permissions.companyContext.id;
    const listed = companies.some(company => company.id === selectedId);
    for (const company of companies) {
        const option = document.createElement('option');
        option.value = company.id;
        option.textContent = company.name || company.id;
        select.append(option);
    }
    if (selectedId && !listed) {
        const option = document.createElement('option');
        option.value = selectedId;
        option.textContent = permissions.companyContext.name || selectedId;
        select.append(option);
    }
    select.value = selectedId || '';
    applyingSelection = false;
    if (error.hidden) error.textContent = '';
}

async function selectCompany(event) {
    if (applyingSelection) return;
    const companyId = event.target.value;
    const error = document.getElementById('companyContextError');
    if (!companyId) {
        renderIndicator();
        return;
    }
    error.hidden = true;
    try {
        await request('/api/admin/context', {
            method: 'POST',
            body: JSON.stringify({ companyId })
        });
        const payload = await request('/api/session');
        rememberAuth(payload);
        permissions = permissionsFromUser(user);
        renderMenu();
        renderIndicator();
        const decision = resolveRoute(location.pathname, permissions);
        if (decision.kind === 'section' && decision.section.area === 'admin') {
            await renderRoute({ remount: true });
        }
    } catch (requestError) {
        if (requestError.status === 401) return;
        renderIndicator();
        error.textContent = requestError.message || 'Could not select that company.';
        error.hidden = false;
    }
}

function welcome() {
    document.getElementById('welcomeText').textContent = `Welcome, ${user.username}`;
}

async function logout() {
    stopBookingNotifications();
    try {
        await request('/api/auth/logout', { method: 'POST', allowUnauthenticated: true });
    } catch {
        // A failed logout should still clear the local UI state.
    }
    user = null;
    permissions = permissionsFromUser(null);
    clearCsrf();
    showLoginPage();
}

export function navigate(path) {
    if (location.pathname !== path) history.pushState({}, '', path);
    setMenuOpen(false);
    return renderRoute();
}

async function renderPasswordGate() {
    stopBookingNotifications();
    welcome();
    document.getElementById('ratesTabs').hidden = true;
    app().classList.add('password-change-required');
    setMenuOpen(false);
    hideViews();
    document.title = 'Rate Ninja | Change password';
    document.getElementById('sectionView').hidden = false;
    if (passwordGateMounted) return;
    clearSection();
    const slot = document.createElement('div');
    slot.id = 'passwordRequired';
    document.getElementById('sectionMount').append(slot);
    passwordGateMounted = true;
    activeUnmount = unmountPasswordRequired;
    activeSection = 'password-required';
    mountPasswordRequired(slot);
}

async function renderRoute(options = {}) {
    if (user?.mustChangePassword) {
        stopBookingNotifications();
        await renderPasswordGate();
        return;
    }
    refreshBookingNotifications();
    const generation = ++renderGeneration;
    welcome();
    renderIndicator();
    const decision = resolveRoute(location.pathname, permissions);
    if (decision.kind === 'redirect') {
        history.replaceState({}, '', decision.path);
        if (generation !== renderGeneration) return;
        return renderRoute();
    }
    setMenuOpen(false);
    markCurrent(decision);
    applyDemoChrome(decision.kind === 'section' && decision.section.demo === true);
    hideViews();
    if (decision.kind === 'not-found') {
        document.title = 'Rate Ninja | Not found';
        document.getElementById('notFoundView').hidden = false;
        return;
    }
    if (decision.kind === 'access-denied') {
        document.title = 'Rate Ninja | Access denied';
        document.getElementById('deniedMessage').textContent = `You do not have access to ${decision.section.label}.`;
        document.getElementById('deniedView').hidden = false;
        return;
    }
    document.title = `Rate Ninja | ${decision.section.label}`;
    if (decision.section.id === 'rates') {
        document.getElementById('ratesView').hidden = false;
        await showRates({ canBook: user?.companyType === 'Freight Forwarder/Customer' });
        return;
    }
    document.getElementById('sectionView').hidden = false;
    if (adminSectionNeedsCompany(permissions, decision.section)) {
        if (!options.remount && sectionBlocked && activeSection === decision.section.id) return;
        clearSection();
        const slot = document.createElement('div');
        document.getElementById('sectionMount').append(slot);
        mountPlaceholder(slot, decision.section.label, 'Select a company');
        activeSection = decision.section.id;
        sectionBlocked = true;
        return;
    }
    if (!options.remount && !sectionBlocked && activeSection === decision.section.id) return;
    clearSection();
    const slot = document.createElement('div');
    document.getElementById('sectionMount').append(slot);
    const module = await decision.section.load();
    if (generation !== renderGeneration) return;
    activeSection = decision.section.id;
    activeUnmount = module.unmount;
    const outcome = await module.mount(slot, {
        user,
        permissions,
        demo: decision.section.demo === true,
        onSignedOut() {
            user = null;
            permissions = permissionsFromUser(null);
        }
    });
    if (generation !== renderGeneration) return;
    const fallback = swarmDemoFallback(outcome);
    if (fallback) {
        applyDemoChrome(false);
        clearSection();
        history.replaceState({}, '', fallback);
        return renderRoute();
    }
}

function markCurrent(decision) {
    const currentPath = decision.kind === 'section' ? decision.section.path : '';
    const ratesTabs = document.getElementById('ratesTabs');
    ratesTabs.hidden = !permissions.signedIn;
    const links = [...menu().querySelectorAll('[role="menuitem"]'), ...ratesTabs.querySelectorAll('a')];
    for (const link of links) {
        if (link.getAttribute('href') === currentPath) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
    }
}

function hideViews() {
    document.getElementById('ratesView').hidden = true;
    document.getElementById('sectionView').hidden = true;
    document.getElementById('notFoundView').hidden = true;
    document.getElementById('deniedView').hidden = true;
    document.getElementById('sailingsModal').hidden = true;
    document.getElementById('contractModal').hidden = true;
    document.getElementById('bookingDialog').hidden = true;
}

function clearSection() {
    if (activeUnmount) activeUnmount();
    activeUnmount = null;
    activeSection = null;
    sectionBlocked = false;
    document.getElementById('sectionMount').replaceChildren();
}
