// Mongoose validators for common fields. An empty value always passes (use
// `required` for that), so optional fields are only checked when filled in.
// The messages reach the user: the error handler turns them into field errors.

const empty = (v) => v == null || String(v).trim() === '';
const rule = (test, message) => ({ validator: (v) => empty(v) || test(String(v).trim()), message });

export const emailRule = rule((v) => /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(v), 'Enter a valid email address');
export const phoneRule = rule((v) => {
  const d = v.replace(/\D/g, '');
  return d.length >= 7 && d.length <= 15 && !/[a-z]/i.test(v);
}, 'Enter a valid phone number (7 to 15 digits)');
export const gstinRule = rule((v) => /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/i.test(v), 'Enter a valid 15-character GSTIN');
export const panRule = rule((v) => /^[A-Z]{5}\d{4}[A-Z]$/i.test(v), 'Enter a valid PAN, e.g. ABCDE1234F');
export const ifscRule = rule((v) => /^[A-Z]{4}0[A-Z0-9]{6}$/i.test(v), 'Enter a valid IFSC, e.g. HDFC0001234');
export const accountNoRule = rule((v) => /^\d{6,18}$/.test(v.replace(/\s/g, '')), 'Account number must be 6 to 18 digits');
export const pincodeRule = rule((v) => /^[1-9]\d{5}$/.test(v), 'Enter a valid 6-digit PIN code');
export const urlRule = rule((v) => /^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+([/?#].*)?$/i.test(v), 'Enter a valid web address');
export const countryCodeRule = rule((v) => /^\+?\d{1,4}$/.test(v), 'Country code must be 1 to 4 digits');
