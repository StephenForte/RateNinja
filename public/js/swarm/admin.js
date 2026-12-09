import { paragraph, textCell } from '../dom.js';
import { read, write } from './client.js';
import { formatWhen } from './time.js';

// A form cannot wrap a <tr> — the HTML parser hoists it and Enter-to-save dies.
// Each row's form lives in a cell. Inputs and Save point at it with the form attribute.
let formSerial = 0;

function nextFormId() {
    formSerial += 1;
    return `swarm-admin-form-${formSerial}`;
}

function button(text, action, className = '') {
    const control = document.createElement('button');
    control.type = action ? 'button' : 'submit';
    control.textContent = text;
    if (className) control.className = className;
    if (action) control.addEventListener('click', action);
    return control;
}

function input(type, value) {
    const control = document.createElement('input');
    control.type = type;
    if (type === 'checkbox') control.checked = value === true;
    else control.value = value == null ? '' : String(value);
    return control;
}

function setTitle(node, title) {
    if (title) node.setAttribute('title', title);
    else if (typeof node.removeAttribute === 'function') node.removeAttribute('title');
    else delete node.attributes.title;
}

function companyRow(company) {
    const formId = nextFormId();
    const row = document.createElement('tr');
    row.setAttribute('data-company-id', String(company.companyId || ''));
    const name = textCell('', 'span', 'swarm-company-name');
    const enabled = input('checkbox', company.enabled === true);
    const project = input('text', company.bbsProject || '');
    const token = input('password', '');
    token.className = 'swarm-token';
    token.setAttribute('autocomplete', 'off');
    const tokenState = textCell(company.hasBbsToken === true ? 'Token set' : 'No token', 'span', 'swarm-token-state');
    const clearNote = paragraph('agent-hint swarm-clear-note', '');
    clearNote.hidden = true;
    const updated = textCell('', 'time', 'swarm-updated');
    const updatedCell = document.createElement('td');
    const error = paragraph('swarm-row-error', '');
    error.hidden = true;
    error.setAttribute('role', 'alert');
    const form = document.createElement('form');
    form.id = formId;
    form.setAttribute('id', formId);
    form.className = 'swarm-admin-form';
    let clearArmed = false;
    let busy = false;

    function applyName(value) {
        const text = value || '';
        name.textContent = text;
        enabled.setAttribute('aria-label', `Enabled for ${text}`);
        project.setAttribute('aria-label', `CloudBBS project for ${text}`);
        token.setAttribute('aria-label', `Token for ${text}`);
    }

    function paintUpdated(value) {
        const when = formatWhen(value);
        updated.textContent = when.text || '—';
        setTitle(updated, when.title);
        setTitle(updatedCell, when.title);
    }

    applyName(company.name || '');
    paintUpdated(company.updatedAt);

    const noteRow = document.createElement('tr');
    noteRow.className = 'swarm-admin-note';
    noteRow.hidden = true;
    function syncNote() {
        noteRow.hidden = clearNote.hidden && error.hidden;
    }
    const clearButton = button('Clear token', () => {
        clearArmed = true;
        token.value = '';
        clearNote.textContent = 'The token will be cleared when you save.';
        clearNote.hidden = false;
        syncNote();
    }, 'agent-button');
    const save = button('Save', null, 'agent-button agent-primary');
    save.setAttribute('form', formId);
    for (const control of [enabled, project, token]) control.setAttribute('form', formId);

    function saveOnEnter(event) {
        if (event.key !== 'Enter' || event.repeat || event.isComposing) return;
        event.preventDefault();
        if (busy || typeof form.requestSubmit !== 'function') return;
        try {
            form.requestSubmit(save);
        } catch {
            form.requestSubmit();
        }
    }
    for (const control of [enabled, project, token]) control.addEventListener('keydown', saveOnEnter);

    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (busy) return;
        busy = true;
        save.disabled = true;
        error.hidden = true;
        error.textContent = '';
        syncNote();
        const body = {
            enabled: enabled.checked === true,
            bbsProject: project.value.trim() ? project.value.trim() : null
        };
        if (token.value !== '') body.bbsToken = token.value;
        else if (clearArmed) body.bbsToken = null;
        try {
            const result = await write(`/api/admin/swarm/companies/${encodeURIComponent(company.companyId)}`, 'PUT', body);
            const saved = result && result.company ? result.company : {};
            token.value = '';
            clearArmed = false;
            clearNote.textContent = '';
            clearNote.hidden = true;
            syncNote();
            tokenState.textContent = saved.hasBbsToken === true ? 'Token set' : 'No token';
            enabled.checked = saved.enabled === true;
            project.value = saved.bbsProject || '';
            paintUpdated(saved.updatedAt);
            if (typeof saved.name === 'string') applyName(saved.name);
        } catch (requestError) {
            error.textContent = requestError.message || 'Request failed.';
            error.hidden = false;
            syncNote();
        } finally {
            busy = false;
            save.disabled = false;
        }
    });

    const nameCell = document.createElement('td');
    nameCell.append(name);
    const enabledCell = document.createElement('td');
    enabledCell.append(enabled);
    const projectCell = document.createElement('td');
    projectCell.append(project);
    const tokenCell = document.createElement('td');
    const tokenFields = document.createElement('div');
    tokenFields.className = 'swarm-admin-token';
    tokenFields.append(tokenState, token, clearButton);
    tokenCell.append(tokenFields);
    updatedCell.append(updated);
    const actionCell = document.createElement('td');
    actionCell.className = 'swarm-admin-actions';
    actionCell.append(form, save);
    row.append(nameCell, enabledCell, projectCell, tokenCell, updatedCell, actionCell);
    const noteCell = document.createElement('td');
    noteCell.setAttribute('colspan', '6');
    const noteBody = document.createElement('div');
    noteBody.className = 'swarm-admin-note-body';
    noteBody.append(clearNote, error);
    noteCell.append(noteBody);
    noteRow.append(noteCell);
    return [row, noteRow];
}

function headerRow() {
    const row = document.createElement('tr');
    for (const label of ['Company', 'Enabled', 'CloudBBS project', 'Token', 'Updated', '']) {
        const cell = textCell(label, 'th');
        cell.setAttribute('scope', 'col');
        row.append(cell);
    }
    return row;
}

export async function renderSettings(view) {
    const payload = await read('/api/admin/swarm/companies');
    const companies = payload && Array.isArray(payload.companies) ? payload.companies : [];
    view.replaceChildren();
    if (!companies.length) {
        view.append(paragraph('agent-empty', 'No customer companies.'));
        return;
    }
    const classes = String(view.className || '').split(/\s+/).filter(Boolean);
    if (!classes.includes('swarm-admin-host')) {
        classes.push('swarm-admin-host');
        view.className = classes.join(' ');
    }
    const scroll = document.createElement('div');
    scroll.className = 'agent-grid-scroll swarm-admin';
    const table = document.createElement('table');
    table.className = 'agent-grid swarm-admin-grid';
    const head = document.createElement('thead');
    head.append(headerRow());
    const body = document.createElement('tbody');
    for (const company of companies) body.append(...companyRow(company));
    table.append(head, body);
    scroll.append(table);
    view.append(scroll);
}
