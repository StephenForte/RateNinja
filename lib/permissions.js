'use strict';

const { db } = require('./db');
const { COMPANY_TYPE_CONTRACT_OWNER, COMPANY_TYPE_CUSTOMER } = require('./constants');
const { companyForUser, getCompanyByRecordId, getUserById } = require('./store');
const { passwordChangeRequired } = require('./accounts');

const COMPANY_ROLE_ADMIN = 'company_admin';

function companyTypeOf(company) {
    return company?.fields?.CompanyType || '';
}

// OAuth and partner surfaces always use the current company type.
function canUsePartner(companyType) {
    return companyType === COMPANY_TYPE_CONTRACT_OWNER || companyType === COMPANY_TYPE_CUSTOMER;
}

function canUsePartnerAccount(userId) {
    return canUsePartner(companyTypeOf(loadActor(userId)?.company));
}

function partnerAudienceError(companyType, audience = 'owner') {
    if (!canUsePartner(companyType)) return 'unsupported_company_type';
    if (audience === 'either') return null;
    if (audience === 'customer') return companyType === COMPANY_TYPE_CUSTOMER ? null : 'customer_only';
    return companyType === COMPANY_TYPE_CONTRACT_OWNER ? null : 'owner_only';
}

function loadActor(userId) {
    if (!userId) return null;
    const row = db.prepare('SELECT company_role, is_system_admin FROM users WHERE id = ?').get(userId);
    const user = getUserById(userId);
    if (!row || !user) return null;
    const company = companyForUser(user);
    return {
        ...user,
        companyRole: row.company_role || 'member',
        isSystemAdmin: row.is_system_admin === 1,
        isCompanyAdmin: row.company_role === COMPANY_ROLE_ADMIN,
        company
    };
}

function isSystemAdmin(user) {
    return Boolean(user && user.isSystemAdmin);
}

function isCompanyAdmin(user) {
    return Boolean(user && user.isCompanyAdmin);
}

function isContractOwnerAdmin(user, company) {
    if (!isCompanyAdmin(user) || !company) return false;
    if (companyTypeOf(company) !== COMPANY_TYPE_CONTRACT_OWNER) return false;
    const home = user.company || companyForUser(user);
    return Boolean(home && home.id === company.id);
}

function contextCompany(company) {
    if (!company) return null;
    return { id: company.id, name: company.fields?.CompanyName || '' };
}

// System admins never fall back to their own company. Company admins always
// resolve to their own company and cannot select another.
function resolveCompanyContext(session) {
    if (!session?.user?.id) {
        return { ok: false, status: 401, error: 'Please sign in to continue.' };
    }
    const actor = loadActor(session.user.id);
    if (!actor || actor.disabled) {
        return { ok: false, status: 401, error: 'Please sign in to continue.' };
    }
    if (isSystemAdmin(actor)) {
        if (!session.companyContextId) {
            return {
                ok: false,
                status: 409,
                code: 'company_context_required',
                error: 'Select a company before administering it.'
            };
        }
        const company = getCompanyByRecordId(session.companyContextId);
        if (!company) {
            return {
                ok: false,
                status: 409,
                code: 'company_context_required',
                error: 'Select a company before administering it.'
            };
        }
        return { ok: true, actor, company };
    }
    if (isCompanyAdmin(actor)) {
        if (!actor.company) {
            return { ok: false, status: 403, error: 'Administrator access is required.' };
        }
        return { ok: true, actor, company: actor.company };
    }
    return { ok: false, status: 403, error: 'Administrator access is required.' };
}

function companyContextMismatch(body, company) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || !company) return null;
    if (!Object.prototype.hasOwnProperty.call(body, 'companyId')) return null;
    if (body.companyId === company.id) return null;
    return {
        ok: false,
        status: 409,
        code: 'company_context_mismatch',
        error: 'The company in this request does not match the selected company.'
    };
}

function targetIsSystemAdmin(target) {
    if (!target) return false;
    if (target.isSystemAdmin === true) return true;
    if (!target.id) return false;
    const row = db.prepare('SELECT is_system_admin FROM users WHERE id = ?').get(target.id);
    return Boolean(row && row.is_system_admin === 1);
}

function canManageUser(actor, target, context) {
    if (!actor || !context?.company || !target) return false;
    const managesThisCompany = isSystemAdmin(actor)
        || (isCompanyAdmin(actor) && actor.company && actor.company.id === context.company.id);
    if (!managesThisCompany) return false;
    const targetCompany = companyForUser(target);
    if (!(targetCompany && targetCompany.id === context.company.id)) return false;
    // Company admins cannot act on a platform system administrator in the same company.
    if (targetIsSystemAdmin(target) && !isSystemAdmin(actor)) return false;
    return true;
}

function canAdministerOwnerData(actor, context) {
    if (!actor || !context?.company) return false;
    if (companyTypeOf(context.company) !== COMPANY_TYPE_CONTRACT_OWNER) return false;
    if (isSystemAdmin(actor)) return true;
    return isContractOwnerAdmin(actor, context.company);
}

function marginTargetInScope(context, targetCompany) {
    if (!context?.company || !targetCompany) return false;
    if (targetCompany.id === context.company.id) return false;
    return companyTypeOf(targetCompany) === COMPANY_TYPE_CUSTOMER;
}

function canOnboardCompanies(actor) {
    return isSystemAdmin(actor);
}

// Home company only. Selected company context is never a booking party (D-020).
function canRequestBooking(actor) {
    if (!actor || actor.disabled || !actor.company) return false;
    return companyTypeOf(actor.company) === COMPANY_TYPE_CUSTOMER;
}

function canDecideBooking(actor, ownerCompanyId) {
    if (!actor || actor.disabled || !actor.company || !ownerCompanyId) return false;
    return actor.company.id === ownerCompanyId;
}

function bookingSide(actor, request) {
    const companyId = actor?.company?.id || '';
    if (!companyId || !request) return 'none';
    const ownerCompanyId = request.ownerCompanyId || request.owner_company_id || '';
    const requestingCompanyId = request.requestingCompanyId || request.requesting_company_id || '';
    if (companyId === ownerCompanyId && companyId === requestingCompanyId) return 'both';
    if (companyId === ownerCompanyId) return 'owner';
    if (companyId === requestingCompanyId) return 'customer';
    return 'none';
}

function assignsSystemAdmin(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
    if (Object.prototype.hasOwnProperty.call(body, 'isSystemAdmin')) return true;
    if (Object.prototype.hasOwnProperty.call(body, 'is_system_admin')) return true;
    if (body.role === 'system_admin') return true;
    const admin = body.admin;
    if (admin && typeof admin === 'object' && !Array.isArray(admin)) {
        if (Object.prototype.hasOwnProperty.call(admin, 'isSystemAdmin')) return true;
        if (Object.prototype.hasOwnProperty.call(admin, 'is_system_admin')) return true;
        if (admin.role === 'system_admin') return true;
    }
    return false;
}

function publicSessionUser(userId, companyContextId) {
    const actor = loadActor(userId);
    const company = actor?.company || null;
    const companyType = companyTypeOf(company);
    const systemAdmin = isSystemAdmin(actor);
    const companyAdmin = isCompanyAdmin(actor);
    const contractOwner = companyType === COMPANY_TYPE_CONTRACT_OWNER;
    let companyContext = null;
    if (systemAdmin) {
        if (companyContextId) companyContext = contextCompany(getCompanyByRecordId(companyContextId));
    } else if (companyAdmin) {
        companyContext = contextCompany(company);
    }
    return {
        username: actor?.displayName || actor?.username || '',
        loginName: actor?.username || '',
        companyName: company?.fields?.CompanyName || '',
        companyType,
        permissions: {
            systemAdmin,
            companyAdmin,
            contractOwner
        },
        mustChangePassword: passwordChangeRequired(userId),
        companyContext,
        isAdmin: companyAdmin,
        isContractOwner: contractOwner
    };
}

module.exports = {
    COMPANY_ROLE_ADMIN,
    canUsePartner,
    canUsePartnerAccount,
    partnerAudienceError,
    loadActor,
    isSystemAdmin,
    isCompanyAdmin,
    isContractOwnerAdmin,
    resolveCompanyContext,
    companyContextMismatch,
    canManageUser,
    canAdministerOwnerData,
    marginTargetInScope,
    canOnboardCompanies,
    canRequestBooking,
    canDecideBooking,
    bookingSide,
    assignsSystemAdmin,
    publicSessionUser
};
