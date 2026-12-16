const {
    COMPANY_TYPE_CONTRACT_OWNER,
    COMPANY_TYPE_CUSTOMER
} = require('./constants');
const {
    normalizeValue,
    mapRateRecord
} = require('./domain');
const {
    mapPredictiveRateRecord,
    latestPredictiveRateRecords,
    calculatePredictiveRate
} = require('./predictive');
const { customerPrice } = require('./pricing');
const store = require('./store');

const ALLOCATION_NOTICE = 'Rate and sailing records are not evidence of allocatable or transferable capacity.';

function marginCompany(link) {
    return {
        fields: {
            MarginPercent: link.marginPercent,
            MarginNumber: link.marginNumber,
            Admin: false
        }
    };
}

// Browsing and predictive browsing both price through customerPrice. fullThirtyDayPeriods
// is omitted for ordinary rates. The mapped object's existing price fields are replaced
// in place so response key order stays the same.
function applyCustomerPrices(mapped, record, link, fullThirtyDayPeriods) {
    const margin = link
        ? { marginPercent: link.marginPercent, marginNumber: link.marginNumber }
        : { marginPercent: 0, marginNumber: 0 };
    const amount = field => (
        fullThirtyDayPeriods == null
            ? record.fields[field]
            : calculatePredictiveRate(record.fields[field], fullThirtyDayPeriods)
    );
    mapped.rate20D = customerPrice(amount('20D Rate'), margin);
    mapped.rate40D = customerPrice(amount('40D rate'), margin);
    mapped.rate40HC = customerPrice(amount('40HC Rate'), margin);
    return mapped;
}

function ownerIdsFor(user) {
    if (!user?.companyRecordId) return [];
    if (user.companyType === COMPANY_TYPE_CONTRACT_OWNER) return [user.companyRecordId];
    if (user.companyType !== COMPANY_TYPE_CUSTOMER) return [];
    return store.listMarginsForCustomer(user.companyRecordId).map(link => link.ownerCompanyId);
}

function appRates(user) {
    if (user.companyType === COMPANY_TYPE_CONTRACT_OWNER) {
        return store.getRatesByOwner(user.companyRecordId).map(record => {
            const mapped = mapRateRecord(record, null);
            applyCustomerPrices(mapped, record, null);
            mapped.contractNumber = record.fields['Contract Number'] || null;
            mapped.ownerCompanyName = user.companyName || '';
            mapped.maxSlotsAllowed = record.maxSlotsAllowed == null ? null : record.maxSlotsAllowed;
            return mapped;
        });
    }
    if (user.companyType !== COMPANY_TYPE_CUSTOMER) return [];
    const rates = [];
    for (const link of store.listMarginsForCustomer(user.companyRecordId)) {
        const margin = marginCompany(link);
        for (const record of store.getRatesByOwner(link.ownerCompanyId)) {
            const mapped = mapRateRecord(record, margin);
            applyCustomerPrices(mapped, record, link);
            mapped.contractNumber = record.fields['Contract Number'] || null;
            mapped.ownerCompanyName = link.ownerCompanyName;
            mapped.maxSlotsAllowed = record.maxSlotsAllowed == null ? null : record.maxSlotsAllowed;
            rates.push(mapped);
        }
    }
    return rates;
}

// The booking snapshot price. Same reads and the same customerPrice call as appRates.
// A missing rate, a soft-deleted rate, a revoked link, and a rate from an unlinked
// owner all return null. The raw base price is not part of the result.
function customerPricedRate(customerCompanyId, rateId) {
    if (!customerCompanyId || typeof rateId !== 'string' || !rateId) return null;
    for (const link of store.listMarginsForCustomer(customerCompanyId)) {
        const record = store.getRatesByOwner(link.ownerCompanyId).find(item => item.id === rateId);
        if (!record) continue;
        const mapped = mapRateRecord(record, marginCompany(link));
        applyCustomerPrices(mapped, record, link);
        mapped.contractNumber = record.fields['Contract Number'] || null;
        mapped.ownerCompanyName = link.ownerCompanyName || '';
        mapped.ownerCompanyId = record.ownerCompanyId;
        mapped.maxSlotsAllowed = record.maxSlotsAllowed == null ? null : record.maxSlotsAllowed;
        return mapped;
    }
    return null;
}

function appPredictiveRates(user, fullThirtyDayPeriods, after) {
    if (user.companyType === COMPANY_TYPE_CONTRACT_OWNER) {
        return latestPredictiveRateRecords(store.getRatesByOwner(user.companyRecordId)).map(record => {
            const mapped = mapPredictiveRateRecord(record, null, fullThirtyDayPeriods, after);
            applyCustomerPrices(mapped, record, null, fullThirtyDayPeriods);
            mapped.ownerCompanyName = user.companyName || '';
            return mapped;
        });
    }
    if (user.companyType !== COMPANY_TYPE_CUSTOMER) return [];
    const rates = [];
    for (const link of store.listMarginsForCustomer(user.companyRecordId)) {
        const margin = marginCompany(link);
        const records = latestPredictiveRateRecords(store.getRatesByOwner(link.ownerCompanyId));
        for (const record of records) {
            const mapped = mapPredictiveRateRecord(record, margin, fullThirtyDayPeriods, after);
            applyCustomerPrices(mapped, record, link, fullThirtyDayPeriods);
            mapped.ownerCompanyName = link.ownerCompanyName;
            rates.push(mapped);
        }
    }
    return rates;
}

function appSailings(user, filters) {
    return store.getSailingsForOwners(ownerIdsFor(user), filters);
}

function baseRateAmount(value) {
    if (value === undefined || value === null || value === '') return null;
    return Math.round(Number(value) || 0);
}

function partnerRateDto(record) {
    const fields = record.fields;
    return {
        id: record.id,
        source: 'base_contract',
        allocationEvidence: false,
        capacityQuantity: null,
        carrier: normalizeValue(fields.Carrier),
        contractOwner: normalizeValue(fields['Contract Owner']),
        ownerCompanyId: record.ownerCompanyId,
        originPort: normalizeValue(fields['Origin Port']),
        destinationPort: normalizeValue(fields['Destination Port/Via Port']),
        inlandDeliveryLocation: normalizeValue(fields['Inland Delivery Location']),
        commodityType: normalizeValue(fields.CommodityType),
        rate20D: baseRateAmount(fields['20D Rate']),
        rate40D: baseRateAmount(fields['40D rate']),
        rate40HC: baseRateAmount(fields['40HC Rate']),
        currency: null,
        rateEffectiveDate: normalizeValue(fields['Rate Effective Date']),
        rateExpirationDate: normalizeValue(fields['Rate Expiration Date']),
        maxSlotsAllowed: record.maxSlotsAllowed,
        updatedAt: null,
        notes: normalizeValue(fields['Notes 1'], '')
    };
}

function partnerSailingDto(record) {
    return {
        id: record.id,
        source: 'base_contract',
        allocationEvidence: false,
        capacityQuantity: null,
        departure: record.Departure || record.departure || null,
        arrival: record.Arrival || record.arrival || null,
        transitTime: record.TransitTime || record.transitTime || null,
        vessel: record.Vessel || record.vessel || null,
        voyage: record.Voyage || record.voyage || null,
        service: record.Service || record.service || null,
        carrier: record.Carrier || record.carrier || null,
        departurePort: record.departurePort || null,
        ownerCompanyId: record.ownerCompanyId || null,
        currency: null,
        updatedAt: null
    };
}

function partnerListMeta(total, page, pageSize, returned) {
    return {
        total,
        page,
        pageSize,
        returned,
        notice: ALLOCATION_NOTICE
    };
}

// The rows appRates returns that expirationAllows still accepts. appRates itself
// stays unfiltered: agents and swarm guards match a sailing date inside the
// rate's own window, including a window that has already ended.
function currentAppRates(user) {
    const { expirationAllows } = require('./booking-requests');
    return appRates(user).filter(rate => expirationAllows(rate.rateExpirationDate));
}

function listAvailableRates(access, query) {
    const { expirationAllows } = require('./booking-requests');
    const fields = ['id', 'carrier', 'originPort', 'destinationPort', 'inlandDeliveryLocation',
        'commodityType', 'contractOwner', 'ownerCompanyName', 'contractNumber', 'rate20D',
        'rate40D', 'rate40HC', 'rateEffectiveDate', 'rateExpirationDate', 'maxSlotsAllowed'];
    const rates = currentAppRates(access).filter(rate => ['carrier', 'originPort', 'destinationPort'].every(key =>
        !query[key] || String(rate[key] || '').toLowerCase() === String(query[key]).toLowerCase()
    )).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    const data = rates.slice((query.page - 1) * query.pageSize, query.page * query.pageSize).map(rate => ({
        ...Object.fromEntries(fields.map(key => [key, rate[key]])),
        notes: rate.notes1,
        bookable: rate.maxSlotsAllowed !== 0 && expirationAllows(rate.rateExpirationDate)
            && [rate.rate20D, rate.rate40D, rate.rate40HC].some(price => price != null)
    }));
    return { data, meta: partnerListMeta(rates.length, query.page, query.pageSize, data.length) };
}

function listPartnerRates(access, query) {
    const { rates, total } = store.queryPartnerRates(access.companyRecordId, query);
    const data = rates.map(partnerRateDto);
    return { data, meta: partnerListMeta(total, query.page, query.pageSize, data.length) };
}

function getPartnerRate(access, rateId) {
    const record = store.getPartnerRate(access.companyRecordId, rateId);
    if (!record) return null;
    return { data: partnerRateDto(record), meta: { notice: ALLOCATION_NOTICE } };
}

function listCustomerSailings(access, query) {
    const sailings = appSailings(access, query).sort((left, right) =>
        String(left.departure || '').localeCompare(String(right.departure || ''))
        || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const data = sailings.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
    return { data, meta: partnerListMeta(sailings.length, query.page, query.pageSize, data.length) };
}

function listPartnerSailings(access, query) {
    const { sailings, total } = store.queryPartnerSailings(access.companyRecordId, query);
    const data = sailings.map(partnerSailingDto);
    return { data, meta: partnerListMeta(total, query.page, query.pageSize, data.length) };
}

function getPartnerSailing(access, sailingId) {
    const record = store.getPartnerSailing(access.companyRecordId, sailingId);
    if (!record) return null;
    return { data: partnerSailingDto(record), meta: { notice: ALLOCATION_NOTICE } };
}

module.exports = {
    ALLOCATION_NOTICE,
    listAvailableRates,
    applyCustomerPrices,
    ownerIdsFor,
    appRates,
    currentAppRates,
    customerPricedRate,
    appPredictiveRates,
    appSailings,
    listPartnerRates,
    getPartnerRate,
    listCustomerSailings,
    listPartnerSailings,
    getPartnerSailing
};
