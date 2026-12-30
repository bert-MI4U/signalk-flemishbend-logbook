'use strict';

function validTimestamp(value) {
  if (typeof value !== 'string' && !(value instanceof Date)) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function chooseObservationTimestamp(meta) {
  meta = meta || {};
  return validTimestamp(meta.observationTimestamp) ||
    validTimestamp(meta.deltaTimestamp) ||
    validTimestamp(meta.receptionTimestamp) ||
    null;
}

function timestampFromSignalKState(state, fallbackReceptionTime) {
  const reception = validTimestamp(fallbackReceptionTime) || new Date();
  const deltaTimestamp = validTimestamp(state && state.timestamp);
  const observationTimestamp = deltaTimestamp || reception;
  return {
    observationTimestamp: observationTimestamp.toISOString(),
    deltaTimestamp: deltaTimestamp ? deltaTimestamp.toISOString() : null,
    receptionTimestamp: reception.toISOString(),
    timestampType: deltaTimestamp ? 'observation' : 'inferred',
    inferred: !deltaTimestamp,
    source: state && state.$source ? String(state.$source) : null
  };
}

function timestampForLogFilename(value) {
  const date = validTimestamp(value) || new Date();
  return date.toISOString().split('T')[0];
}

function nmeaDateTime(value) {
  const date = validTimestamp(value) || new Date();
  const pad2 = n => String(Math.floor(n)).padStart(2, '0');
  return {
    hhmmss: pad2(date.getUTCHours()) + pad2(date.getUTCMinutes()) + pad2(date.getUTCSeconds()),
    ddmmyy: pad2(date.getUTCDate()) + pad2(date.getUTCMonth() + 1) +
      String(date.getUTCFullYear()).slice(2)
  };
}

module.exports = {
  validTimestamp,
  chooseObservationTimestamp,
  timestampFromSignalKState,
  timestampForLogFilename,
  nmeaDateTime
};
