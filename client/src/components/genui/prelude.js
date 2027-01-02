globalThis.Intl ??= {
  NumberFormat: class {
    constructor(_, options) {
      this.precision = options?.maximumFractionDigits ?? 6;
    }
    format(value) {
      return String(Number(Number(value).toFixed(this.precision)));
    }
  },
};
globalThis.atob = function (data) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "",
    bits = 0,
    buffer = 0;
  for (const ch of data) {
    const val = chars.indexOf(ch);
    if (val < 0) continue;
    buffer = (buffer << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((buffer >> bits) & 255);
    }
  }
  return out;
};
