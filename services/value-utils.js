function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Any non-null, non-array object, whatever its prototype (a Map or a class
// instance passes). isPlainObject above is the strict check.
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ensureArray(value, fallback = []) {
  return Array.isArray(value) ? value : fallback;
}

module.exports = {
  ensureArray,
  isPlainObject,
  isRecord,
};
