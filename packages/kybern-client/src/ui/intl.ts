// Kybern UI: a small stand-in for `Intl` in engines built without it (QuickJS).
//
// Blocks format numbers and dates all the time (`n.toLocaleString()`, `date.toLocaleDateString(...)`). Without
// this, QuickJS ignores the locale and options and prints `1234567.891` or `01/05/2026`. The stand-in covers the
// common options in English: grouping, fraction digits, percent, a few currencies, compact numbers, and dates with
// weekday/month/day/year/hour/minute. Engines with a real `Intl` (Hermes, V8, JavaScriptCore) keep theirs.

export const INTL_SHIM = String.raw`(function () {
if (typeof Intl !== "undefined") return;
var MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];
var DAYS = ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
var SYMBOLS = { USD: "$", EUR: "€", GBP: "£", JPY: "¥", CNY: "¥", INR: "₹", IDR: "Rp", AUD: "A$", CAD: "CA$", CHF: "CHF ", KRW: "₩", BRL: "R$" };
function group(int) { return int.replace(/\B(?=(\d{3})+(?!\d))/g, ","); }
function fixed(n, o) {
  var min = o.minimumFractionDigits, max = o.maximumFractionDigits;
  if (max === undefined) max = Math.max(min || 0, o.style === "currency" ? 2 : 3);
  if (min === undefined) min = o.style === "currency" ? Math.min(2, max) : 0;
  if (max < min) max = min;
  var s = Math.abs(n).toFixed(max);
  if (max > min) s = s.replace(new RegExp("(\\.\\d{" + min + "}\\d*?)0+$"), "$1").replace(/\.$/, "");
  var parts = s.split(".");
  var int = o.useGrouping === false ? parts[0] : group(parts[0]);
  return int + (parts[1] ? "." + parts[1] : "");
}
function formatNumber(n, o) {
  o = o || {};
  n = Number(n);
  if (!isFinite(n)) return isNaN(n) ? "NaN" : (n < 0 ? "-∞" : "∞");
  var sign = n < 0 ? "-" : "", suffix = "";
  if (o.style === "percent") { n = n * 100; if (o.maximumFractionDigits === undefined) o = Object.assign({}, o, { maximumFractionDigits: 0 }); suffix = "%"; }
  if (o.notation === "compact") {
    var a = Math.abs(n), units = [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]];
    for (var i = 0; i < units.length; i++) if (a >= units[i][0]) { n = n / units[i][0]; suffix = units[i][1] + suffix; break; }
    if (o.maximumFractionDigits === undefined) o = Object.assign({}, o, { maximumFractionDigits: Math.abs(n) < 100 ? 1 : 0 });
  }
  var body = fixed(n, o);
  if (o.style === "currency") { var c = String(o.currency || "USD").toUpperCase(); return sign + (SYMBOLS[c] || c + " ") + body + suffix; }
  if (o.style === "unit" && o.unit) suffix += " " + o.unit;
  return sign + body + suffix;
}
function pad(n) { return n < 10 ? "0" + n : "" + n; }
function formatDate(d, locale, o, defaults) {
  d = d instanceof Date ? d : new Date(d);
  if (isNaN(d.getTime())) return "Invalid Date";
  o = o || {};
  var has = o.weekday || o.year || o.month || o.day || o.hour || o.minute || o.second || o.dateStyle || o.timeStyle;
  if (!has) o = Object.assign({}, o, defaults);
  if (o.dateStyle) o = Object.assign({}, o, o.dateStyle === "full" ? { weekday: "long", year: "numeric", month: "long", day: "numeric" } : o.dateStyle === "long" ? { year: "numeric", month: "long", day: "numeric" } : o.dateStyle === "medium" ? { year: "numeric", month: "short", day: "numeric" } : { year: "2-digit", month: "numeric", day: "numeric" });
  if (o.timeStyle) o = Object.assign({}, o, { hour: "numeric", minute: "2-digit" });
  var utc = o.timeZone === "UTC" || o.timeZone === "Etc/UTC";
  var Y = utc ? d.getUTCFullYear() : d.getFullYear(), M = utc ? d.getUTCMonth() : d.getMonth(), D = utc ? d.getUTCDate() : d.getDate();
  var W = utc ? d.getUTCDay() : d.getDay(), h = utc ? d.getUTCHours() : d.getHours(), m = utc ? d.getUTCMinutes() : d.getMinutes(), s = utc ? d.getUTCSeconds() : d.getSeconds();
  var us = !locale || /^en-US/i.test(String(locale)) || String(locale) === "en";
  var date = "", out = [];
  var mon = o.month === "long" ? MONTHS[M] : o.month === "short" ? MONTHS[M].slice(0, 3) : o.month === "narrow" ? MONTHS[M][0] : o.month ? (o.month === "2-digit" ? pad(M + 1) : String(M + 1)) : "";
  var day = o.day ? (o.day === "2-digit" ? pad(D) : String(D)) : "";
  var year = o.year ? (o.year === "2-digit" ? pad(Y % 100) : String(Y)) : "";
  if (o.month && /^[0-9]/.test(mon)) {
    var parts = us ? [mon, day, year] : [day, mon, year];
    date = parts.filter(Boolean).join("/");
  } else if (mon) {
    date = us ? [mon + (day ? " " + day : ""), year].filter(Boolean).join(", ") : [day, mon, year].filter(Boolean).join(" ");
  } else {
    date = [day, year].filter(Boolean).join(" ");
  }
  if (o.weekday) out.push((o.weekday === "long" ? DAYS[W] : DAYS[W].slice(0, 3)) + (date ? "," : ""));
  if (date) out.push(date);
  if (o.hour || o.minute) {
    var h12 = o.hour12 !== undefined ? o.hour12 : us;
    var time = h12 ? (h % 12 || 12) + (o.minute ? ":" + pad(m) : "") + (o.second ? ":" + pad(s) : "") + " " + (h < 12 ? "AM" : "PM")
      : pad(h) + (o.minute ? ":" + pad(m) : "") + (o.second ? ":" + pad(s) : "");
    if (out.length) out[out.length - 1] += ",";
    out.push(time);
  }
  return out.join(" ");
}
function NumberFormat(locale, options) { if (!(this instanceof NumberFormat)) return new NumberFormat(locale, options); this.o = Object.assign({}, options); }
NumberFormat.prototype.format = function (n) { return formatNumber(n, this.o); };
NumberFormat.prototype.resolvedOptions = function () { return Object.assign({ locale: "en-US" }, this.o); };
function DateTimeFormat(locale, options) { if (!(this instanceof DateTimeFormat)) return new DateTimeFormat(locale, options); this.l = locale; this.o = Object.assign({}, options); }
DateTimeFormat.prototype.format = function (d) { return formatDate(d === undefined ? new Date() : d, this.l, this.o, { year: "numeric", month: "numeric", day: "numeric" }); };
DateTimeFormat.prototype.resolvedOptions = function () { return Object.assign({ locale: "en-US", timeZone: "UTC" }, this.o); };
Object.defineProperty(globalThis, "Intl", { value: { NumberFormat: NumberFormat, DateTimeFormat: DateTimeFormat }, writable: true, configurable: true });
Number.prototype.toLocaleString = function (locale, options) { return formatNumber(this, options); };
Date.prototype.toLocaleDateString = function (locale, options) { return formatDate(this, locale, options, { year: "numeric", month: "numeric", day: "numeric" }); };
Date.prototype.toLocaleTimeString = function (locale, options) { return formatDate(this, locale, options, { hour: "numeric", minute: "2-digit", second: "2-digit" }); };
Date.prototype.toLocaleString = function (locale, options) { return formatDate(this, locale, options, { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" }); };
})();`;
