const mangayomiSources = [
  {
    "id": 5738565392,
    "name": "Comix",
    "lang": "en",
    "baseUrl": "https://comix.li",
    "apiUrl": "https://comix.li/api/v1/",
    "iconUrl": "https://www.google.com/s2/favicons?sz=128&domain=https://comix.li",
    "typeSource": "single",
    "itemType": 0,
    "isNsfw": false,
    "version": "0.3.6",
    "pkgPath": "manga/src/en/comix.js"
  }
];

// ---------------------------------------------------------------------------
// Constants and fallback data
// ---------------------------------------------------------------------------


const COMIX_B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

let COMIX_SESSION = null;
// The site left comix.to in December 2026 for these mirrors, which share one
// account and backend.  comix.to now serves only a "we're moving" page.
const COMIX_DEFAULT_BASE = "https://comix.li";
const COMIX_RETIRED_HOSTS = /^https?:\/\/(www\.)?comix\.to$/i;
// Origin of the site the signing bundle was fetched from; its location stub
// must match it.
let COMIX_ORIGIN = COMIX_DEFAULT_BASE;
let COMIX_LAST_TOKEN = "";

// ---------------------------------------------------------------------------
// Byte / encoding helpers (no TextEncoder, atob, btoa or crypto.subtle:
// Mangayomi's JS runtime does not guarantee them)
// ---------------------------------------------------------------------------

function comixUtf8Encode(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
        let c = str.charCodeAt(i);
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
            const c2 = str.charCodeAt(i + 1);
            if (c2 >= 0xdc00 && c2 <= 0xdfff) {
                c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
                i++;
            }
        }
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
}

function comixUtf8Decode(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length;) {
        const b = bytes[i++];
        if (b < 0x80) s += String.fromCharCode(b);
        else if (b < 0xe0) {
            const b2 = bytes[i++];
            s += String.fromCharCode(((b & 0x1f) << 6) | (b2 & 0x3f));
        } else if (b < 0xf0) {
            const b2 = bytes[i++], b3 = bytes[i++];
            s += String.fromCharCode(((b & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
        } else {
            const b2 = bytes[i++], b3 = bytes[i++], b4 = bytes[i++];
            let cp = ((b & 7) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f);
            cp -= 0x10000;
            s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
        }
    }
    return s;
}

function comixB64Decode(str) {
    const lookup = {};
    for (let i = 0; i < 64; i++) lookup[COMIX_B64[i]] = i;
    lookup["+"] = 62;
    lookup["/"] = 63;
    const out = [];
    let buf = 0, bits = 0;
    for (let i = 0; i < str.length; i++) {
        const v = lookup[str.charAt(i)];
        if (v === undefined) continue;
        buf = ((buf << 6) | v) & 0xffffff;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out.push((buf >> bits) & 255);
        }
    }
    return new Uint8Array(out);
}

// ---------------------------------------------------------------------------
// Request signing: the site's own `secure` bundle
// ---------------------------------------------------------------------------

// The site signs every API call (the `_` query token) and decrypts responses
// inside a JS-VM protected bundle (secure-<build>-<hash>.js).  Each build
// rekeys and re-obfuscates it, so nothing is reimplemented here: the bundle is
// downloaded, evaluated, and its own axios interceptors are driven directly.
// The bundle exports an installer r(client, handler) that registers a request
// interceptor (adds params._) and a response interceptor (decrypts).  It only
// needs a handful of browser globals, provided by comixPrepareEnv().

let COMIX_ENV = "";

// Engine fingerprint for diagnostics: which language features are missing and
// how a few quirk-prone operations behave.
function comixProbe() {
    const miss = [];
    const checks = {
        "A.at": function () { return [].at; }, "A.flat": function () { return [].flat; },
        "A.flatMap": function () { return [].flatMap; }, "A.findLast": function () { return [].findLast; },
        "A.includes": function () { return [].includes; }, "A.fill": function () { return [].fill; },
        "O.fromEntries": function () { return Object.fromEntries; }, "O.entries": function () { return Object.entries; },
        "O.gOPDs": function () { return Object.getOwnPropertyDescriptors; },
        "S.padStart": function () { return "".padStart; }, "S.replaceAll": function () { return "".replaceAll; },
        "S.matchAll": function () { return "".matchAll; }, "S.at": function () { return "".at; },
        "P.allSettled": function () { return Promise.allSettled; }, "BigInt": function () { return BigInt; },
        "Sym.asyncIter": function () { return Symbol.asyncIterator; }, "Proxy": function () { return Proxy; },
        "Reflect": function () { return Reflect; }, "WeakRef": function () { return WeakRef; },
        "DataView": function () { return DataView; }, "BigInt64": function () { return BigInt64Array; },
        "F64": function () { return Float64Array; }, "AB.slice": function () { return ArrayBuffer.prototype.slice; },
        "U8.set": function () { return Uint8Array.prototype.set; }, "U8.from": function () { return Uint8Array.from; },
        "M.imul": function () { return Math.imul; }, "M.clz32": function () { return Math.clz32; },
        "M.trunc": function () { return Math.trunc; }, "Intl": function () { return Intl; },
        "Err.cst": function () { return Error.captureStackTrace; }, "globalThis": function () { return globalThis; },
        "queueMicrotask": function () { return queueMicrotask; }, "structuredClone": function () { return structuredClone; }
    };
    for (const n in checks) {
        let ok = false;
        try { ok = checks[n]() !== undefined; } catch (e) { }
        if (!ok) miss.push(n);
    }
    let q = "";
    try { q += "s" + [10, 9, 1].sort().join(""); } catch (e) { }
    try { q += "n" + (0.1 + 0.2) + "," + (255).toString(36) + "," + (-5 >>> 0); } catch (e) { }
    try { q += "f" + Function.prototype.toString.call(Math.max).replace(/s+/g, "").slice(0, 22); } catch (e) { }
    try { q += "e" + String(new Error("x").stack).replace(/s+/g, "").slice(0, 24); } catch (e) { }
    try { q += "d" + new Date(0).getTimezoneOffset(); } catch (e) { }
    return "miss=" + miss.join("|") + " q=" + q;
}


// The bundle mixes browser globals into its tokens, so it must not see the
// host app's own (differing) navigator/window/document shims.  It runs in a
// sandbox: its free variables are shadowed by the private values below, which
// reproduce the environment its tokens were verified against.
function comixSandbox() {
    const host = typeof globalThis !== "undefined" ? globalThis : this;
    try {
        COMIX_ENV = comixProbe() + " tk=" + String(COMIX_LAST_TOKEN).slice(0, 10);
    } catch (e) { }

    const noop = function () { };
    const el = function () {
        return {
            style: {}, children: [], childNodes: [], classList: { add: noop, remove: noop, contains: noop },
            setAttribute: noop, getAttribute: function () { return null; }, removeAttribute: noop,
            appendChild: noop, append: noop, prepend: noop, insertBefore: noop, removeChild: noop, remove: noop,
            addEventListener: noop, removeEventListener: noop, contains: function () { return false; },
            querySelector: function () { return null; }, querySelectorAll: function () { return []; },
            getBoundingClientRect: function () { return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0 }; },
            getContext: function () { return null; }
        };
    };
    const g = {};
    g.globalThis = g;
    g.self = g;
    g.window = g;
    g.navigator = { appCodeName: "Mozilla", userAgent: "Mozilla/5.0" };
    g.location = {
        href: COMIX_ORIGIN + "/", origin: COMIX_ORIGIN, host: COMIX_ORIGIN.replace(/^https?:\/\//, ""),
        hostname: COMIX_ORIGIN.replace(/^https?:\/\//, "").replace(/:\d+$/, ""), pathname: "/",
        protocol: "https:", search: "", hash: ""
    };
    const doc = el();
    doc.cookie = "";
    doc.referrer = "";
    doc.title = "";
    doc.hidden = false;
    doc.visibilityState = "visible";
    doc.documentElement = el();
    doc.body = el();
    doc.head = el();
    doc.createElement = el;
    g.document = doc;
    g.setTimeout = function () { return 0; };
    g.setInterval = function () { return 0; };
    g.clearTimeout = noop;
    g.clearInterval = noop;
    g.TextEncoder = function () { this.encoding = "utf-8"; };
    g.TextEncoder.prototype.encode = function (str) { return comixUtf8Encode(String(str === undefined ? "" : str)); };
    g.TextDecoder = function () { this.encoding = "utf-8"; };
    g.TextDecoder.prototype.decode = function (buf) {
        if (!buf) return "";
        return comixUtf8Decode(buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer ? buf.buffer : buf));
    };
    g.atob = function (str) {
        const b = comixB64Decode(String(str));
        let o = "";
        for (let i = 0; i < b.length; i++) o += String.fromCharCode(b[i]);
        return o;
    };
    g.btoa = function (str) {
        const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        str = String(str);
        let o = "";
        for (let i = 0; i < str.length; i += 3) {
            const x = str.charCodeAt(i), y = str.charCodeAt(i + 1), z = str.charCodeAt(i + 2);
            o += A[x >> 2] + A[((x & 3) << 4) | ((y || 0) >> 4)] +
                (isNaN(y) ? "=" : A[((y & 15) << 2) | ((z || 0) >> 6)]) + (isNaN(z) ? "=" : A[z & 63]);
        }
        return o;
    };
    // Host features the verified environment did not have stay hidden.
    const hidden = ["crypto", "performance", "fetch", "process", "require", "module", "exports", "Buffer",
        "XMLHttpRequest", "localStorage", "sessionStorage", "indexedDB", "screen", "history", "global",
        "queueMicrotask", "MutationObserver", "Worker"];
    for (let i = 0; i < hidden.length; i++) g[hidden[i]] = undefined;
    return g;
}

// Mangayomi's HTTP layer decodes a script served without a charset as latin1,
// which turns every UTF-8 sequence in the bundle into separate characters and
// silently changes the bundle's decryption key (tokens then come out wrong).
// If the text only holds chars <= 0xFF and re-reads as strictly valid UTF-8,
// it was mis-decoded and is converted back.
function comixFixEncoding(src) {
    const n = src.length;
    let high = 0;
    for (let i = 0; i < n; i++) {
        const c = src.charCodeAt(i);
        if (c > 255) return src;
        if (c > 127) high++;
    }
    if (!high) return src;
    const bytes = new Uint8Array(n);
    for (let i = 0; i < n; i++) bytes[i] = src.charCodeAt(i);
    for (let i = 0; i < n;) {
        const b = bytes[i];
        let extra = 0;
        if (b < 0x80) extra = 0;
        else if (b >= 0xc2 && b <= 0xdf) extra = 1;
        else if (b >= 0xe0 && b <= 0xef) extra = 2;
        else if (b >= 0xf0 && b <= 0xf4) extra = 3;
        else return src;
        for (let k = 1; k <= extra; k++) {
            if (i + k >= n || (bytes[i + k] & 0xc0) !== 0x80) return src;
        }
        i += extra + 1;
    }
    return comixUtf8Decode(bytes);
}

// Evaluates the bundle and returns { request, response } interceptor functions.
function comixLoadSecure(src) {
    src = comixFixEncoding(src);
    if (/(^|[;}\s])import\s*[{*"'(]/.test(src.slice(0, 2000))) {
        throw new Error("secure bundle has imports");
    }
    const em = /export\s*\{([^}]*)\}\s*;?\s*$/.exec(src);
    if (!em) throw new Error("secure bundle exports not found");
    const names = [];
    const pairs = em[1].split(",");
    for (let i = 0; i < pairs.length; i++) {
        const parts = pairs[i].trim().split(/\s+as\s+/);
        if (parts[0]) names.push({ local: parts[0], exported: parts[parts.length - 1] });
    }
    let ret = "return {";
    for (let i = 0; i < names.length; i++) ret += (i ? "," : "") + JSON.stringify(names[i].exported) + ":" + names[i].local;
    ret += "};";
    const body = src.slice(0, em.index) + ";" + ret;

    const sb = comixSandbox();
    const keys = [];
    const vals = [];
    for (const k in sb) {
        if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k)) { keys.push(k); vals.push(sb[k]); }
    }
    const mod = (new Function(keys.join(","), body)).apply(undefined, vals);

    // Find the installer: the exported function that registers interceptors.
    for (const k in mod) {
        if (typeof mod[k] !== "function") continue;
        let req = null, res = null;
        const client = {
            interceptors: {
                request: { use: function (f) { req = f; } },
                response: { use: function (f) { res = f; } }
            }
        };
        try {
            mod[k](client, function () { });
        } catch (e) {
            continue;
        }
        if (req) return { request: req, response: res };
    }
    throw new Error("secure bundle installer not found");
}

// "order[x]" / "types[0]" flat keys -> nested objects / arrays, the shape the
// site's own axios call passes to the interceptor.
function comixNestParams(flat) {
    const out = {};
    for (const key in flat) {
        if (!Object.prototype.hasOwnProperty.call(flat, key)) continue;
        const v = flat[key];
        if (v === undefined || v === null || v === "") continue;
        const m = /^([^\[]+)((?:\[[^\]]*\])*)$/.exec(key);
        if (!m || !m[2]) { out[key] = v; continue; }
        const path = [m[1]];
        const re = /\[([^\]]*)\]/g;
        let pm;
        while ((pm = re.exec(m[2]))) path.push(pm[1]);
        let cur = out;
        for (let i = 0; i < path.length - 1; i++) {
            const nextIsIndex = /^\d+$/.test(path[i + 1]) || path[i + 1] === "";
            if (cur[path[i]] === undefined) cur[path[i]] = nextIsIndex ? [] : {};
            cur = cur[path[i]];
        }
        const last = path[path.length - 1];
        if (Array.isArray(cur)) {
            if (last === "") cur.push(v); else cur[parseInt(last, 10)] = v;
        } else {
            cur[last] = v;
        }
    }
    return out;
}

// axios-style query string (brackets percent-encoded, arrays as k[]=v).
function comixSerialize(params) {
    const parts = [];
    function add(k, v) {
        if (v === undefined || v === null) return;
        if (Array.isArray(v)) {
            for (let i = 0; i < v.length; i++) add(k + "[]", v[i]);
        } else if (typeof v === "object") {
            for (const s in v) add(k + "[" + s + "]", v[s]);
        } else {
            parts.push(encodeURIComponent(k).replace(/%5B/gi, "%5B").replace(/%5D/gi, "%5D") +
                "=" + encodeURIComponent(String(v)));
        }
    }
    for (const k in params) if (Object.prototype.hasOwnProperty.call(params, k)) add(k, params[k]);
    return parts.join("&");
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function comixResolveUrl(base, rel) {
    if (!rel) return "";
    if (/^https?:\/\//i.test(rel)) return rel;
    if (rel.indexOf("//") === 0) return "https:" + rel;
    if (rel.charAt(0) === "/") {
        const m = /^(https?:\/\/[^\/]+)/.exec(base);
        return (m ? m[1] : COMIX_DEFAULT_BASE) + rel;
    }
    const dir = base.slice(0, base.lastIndexOf("/") + 1);
    return dir + rel;
}

function comixAbsUrl(base, p) {
    if (!p) return "";
    if (/^https?:\/\//i.test(p)) return p;
    if (p.indexOf("//") === 0) return "https:" + p;
    if (p.charAt(0) === "/") return base + p;
    return base + "/" + p;
}

// Page image URL: item paths are relative to the chapter's CDN base
// (result.pages.baseUrl).  Absolute item URLs are kept; with no CDN base the
// path falls back to the site origin.
function comixPageUrl(cdnBase, siteBase, path) {
    if (/^https?:\/\//i.test(path)) return path;
    if (path.indexOf("//") === 0) return "https:" + path;
    if (!cdnBase) return comixAbsUrl(siteBase, path);
    if (cdnBase.indexOf("//") === 0) cdnBase = "https:" + cdnBase;
    const baseSlash = cdnBase.charAt(cdnBase.length - 1) === "/";
    const pathSlash = path.charAt(0) === "/";
    if (baseSlash && pathSlash) return cdnBase + path.slice(1);
    if (!baseSlash && !pathSlash) return cdnBase + "/" + path;
    return cdnBase + path;
}

function comixStripHtml(html) {
    if (!html) return "";
    return String(html)
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/p>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function comixParseRelativeDate(s) {
    const now = Date.now();
    if (!s) return String(now);
    const m = /(\d+)\s*([a-z]+)\s*ago/i.exec(String(s));
    if (!m) {
        const d = new Date(String(s));
        return isNaN(d.getTime()) ? String(now) : String(d.getTime());
    }
    const n = parseInt(m[1], 10);
    const unit = m[2].toLowerCase();
    let ms = 0;
    if (unit === "s" || unit === "sec" || unit === "secs" || unit === "second" || unit === "seconds") ms = n * 1000;
    else if (unit === "m" || unit === "min" || unit === "mins" || unit === "minute" || unit === "minutes") ms = n * 60000;
    else if (unit === "h" || unit === "hr" || unit === "hrs" || unit === "hour" || unit === "hours") ms = n * 3600000;
    else if (unit === "d" || unit === "day" || unit === "days") ms = n * 86400000;
    else if (unit === "w" || unit === "wk" || unit === "wks" || unit === "week" || unit === "weeks") ms = n * 604800000;
    else if (unit === "mo" || unit === "mos" || unit === "month" || unit === "months") ms = n * 2592000000;
    else if (unit === "y" || unit === "yr" || unit === "yrs" || unit === "year" || unit === "years") ms = n * 31536000000;
    return String(now - ms);
}

function comixStatus(s) {
    switch (s) {
        case "releasing": return 0;
        case "finished": return 1;
        case "on_hiatus": return 2;
        case "discontinued": return 3;
        case "not_yet_released": return 4;
        default: return 5;
    }
}

function comixSelectOption(name, value) {
    return { type_name: "SelectOption", name: name, value: value };
}

function comixCheckBox(name, value) {
    return { type_name: "CheckBox", name: name, value: value, state: false };
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

class DefaultExtension extends MProvider {
    constructor() {
        super();
        this.client = new Client();
    }

    get supportsLatest() {
        return true;
    }

    getBaseUrl() {
        try {
            const v = new SharedPreferences().get("domain_url");
            if (v && String(v).length) {
                let b = String(v).trim();
                while (b.length > 1 && b.charAt(b.length - 1) === "/") b = b.slice(0, -1);
                // Older versions stored comix.to as the preference value; it
                // now only shows a domain-move page.
                if (b.length && !COMIX_RETIRED_HOSTS.test(b)) return b;
            }
        } catch (e) { }
        let b = (this.source && this.source.baseUrl) ? this.source.baseUrl : COMIX_DEFAULT_BASE;
        if (COMIX_RETIRED_HOSTS.test(b.replace(/\/+$/, ""))) b = COMIX_DEFAULT_BASE;
        while (b.length > 1 && b.charAt(b.length - 1) === "/") b = b.slice(0, -1);
        return b;
    }

    // Source-wide headers.  Mangayomi calls this once with the base URL and
    // applies the result to EVERY image it loads for this source (covers and
    // chapter pages, reader and downloads), on top of any per-page headers.
    // comix.to's own reader loads page images with referrerPolicy
    // "no-referrer", so this set must not carry Referer/Origin or a JSON
    // Accept.  API calls use apiHeaders() instead.
    getHeaders(url) {
        const headers = this.identityHeaders();
        headers["Accept"] = "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5";
        return headers;
    }

    apiHeaders(extra) {
        const headers = this.identityHeaders();
        if (extra) for (const k in extra) headers[k] = extra[k];
        headers["Accept"] = "application/json, text/plain, */*";
        headers["Referer"] = this.getBaseUrl() + "/";
        headers["Origin"] = this.getBaseUrl();
        return headers;
    }

    identityHeaders() {
        const headers = {};
        // Do not hardcode a User-Agent here.  comix.to's human check issues a
        // cookie bound to the browser that solved it, and Mangayomi applies the
        // WebView's own UA together with the stored cookie only when the source
        // leaves the header out.  A fixed desktop UA made that pair mismatch.
        // A preference remains for users who paste a cookie from an external
        // browser and need to match that browser's UA too.
        try {
            const ua = new SharedPreferences().get("user_agent");
            if (ua && String(ua).trim()) {
                headers["User-Agent"] = String(ua).replace(/[\r\n]+/g, " ").trim();
            }
        } catch (e) { }
        // Optional escape hatch for the site's Turnstile check.  The app's
        // normal cookie store is used automatically; this preference only
        // overrides it when the user pastes a Cookie header from a browser
        // that has already passed the check.
        try {
            const raw = new SharedPreferences().get("cookie");
            if (raw && String(raw).trim()) {
                headers["Cookie"] = String(raw).replace(/[\r\n]+/g, " ").trim();
            }
        } catch (e) { }
        return headers;
    }

    async ensureSession() {
        if (COMIX_SESSION) return COMIX_SESSION;

        const base = this.getBaseUrl();
        const home = (await this.client.get(base + "/", {
            "Accept": "text/html,application/xhtml+xml"
        })).body || "";

        let mainPath = "";
        let m = /src="([^"]*main-[^"]+\.js)"/.exec(home);
        if (m) {
            mainPath = m[1];
        } else {
            const re = /src="([^"]+\.js)"/g;
            while ((m = re.exec(home))) {
                if (/main[-.]/.test(m[1])) {
                    mainPath = m[1];
                    break;
                }
            }
        }
        if (!mainPath) {
            if (/moving to a new domain/i.test(home)) {
                const doms = [];
                const dre = /href="(https:\/\/comix\.[a-z]+)\/?"/g;
                let dm;
                while ((dm = dre.exec(home))) if (doms.indexOf(dm[1]) < 0) doms.push(dm[1]);
                throw new Error("Comix: " + base + " has moved. Set the extension's base URL " +
                    "preference to one of the official domains" + (doms.length ? " (" + doms.join(", ") + ")" : "") + ".");
            }
            throw new Error("Comix: main bundle not found on " + base);
        }
        COMIX_ORIGIN = (/^(https?:\/\/[^\/]+)/.exec(base) || [0, COMIX_DEFAULT_BASE])[1];
        const mainUrl = comixResolveUrl(base + "/", mainPath);
        const mainSrc = (await this.client.get(mainUrl, { "Accept": "*/*" })).body || "";

        // The signing bundle is secure-<build>-<hash>.js, imported by main or
        // apicore.  Collect candidates by name first; if the name scheme
        // changes, fall back to trying every chunk the entry bundles reference.
        const seen = {};
        const named = [];
        const others = [];
        const addCandidates = function (text, from) {
            const re = /[\w./-]*[A-Za-z0-9_-]+\.js/g;
            let mm;
            while ((mm = re.exec(text))) {
                const u = comixResolveUrl(from, mm[0]);
                if (seen[u] || u === from) continue;
                seen[u] = true;
                (/secure/i.test(mm[0]) ? named : others).push(u);
            }
        };
        addCandidates(home, base + "/");
        addCandidates(mainSrc, mainUrl);
        const am = /apicore-[A-Za-z0-9_-]+\.js/.exec(mainSrc);
        if (am) {
            const apiUrl = comixResolveUrl(mainUrl, am[0]);
            try {
                addCandidates((await this.client.get(apiUrl, { "Accept": "*/*" })).body || "", apiUrl);
            } catch (e) { }
        }

        const candidates = named.concat(others);
        let lastError = "no signing bundle found";
        for (let i = 0; i < candidates.length && i < 40; i++) {
            let src = "";
            try {
                src = (await this.client.get(candidates[i], { "Accept": "*/*" })).body || "";
            } catch (e) {
                continue;
            }
            // Only VM-protected chunks that export an installer are of interest.
            if (src.length < 20000 || !/export\s*\{[^}]*\}\s*;?\s*$/.test(src)) continue;
            try {
                COMIX_SESSION = {
                    secure: comixLoadSecure(src),
                    secUrl: candidates[i]
                };
                return COMIX_SESSION;
            } catch (e) {
                lastError = String(e);
            }
        }
        throw new Error("Comix: could not load the site's signing bundle (" + lastError +
            "). The site changed its protection; the extension needs an update.");
    }

    // Decode one API response.  Depending on the endpoint and on how the
    // token was minted the site answers with plain JSON, with {"e":"..."}
    // JSON (x-enc: 2), or with an encrypted binary body (x-enc: 3,
    // application/octet-stream).  The bundle's own response interceptor
    // decrypts the last two.  Mangayomi's HTTP layer hands binary bodies over
    // as a latin1 string, so every char code is one byte.
    async parseApiResponse(res, session, cfg) {
        const headers = res.headers || {};
        const lower = {};
        let enc = "", ctype = "";
        for (const hk in headers) {
            const lk = String(hk).toLowerCase();
            lower[lk] = headers[hk];
            if (lk === "x-enc") enc = String(headers[hk]);
            else if (lk === "content-type") ctype = String(headers[hk]).toLowerCase();
        }
        const raw = String(res.body || "");
        const binary = ctype.indexOf("octet-stream") !== -1 && !/^\s*[[{]/.test(raw);
        const encJson = !binary && /^\s*\{\s*"e"\s*:/.test(raw);

        if (binary || encJson) {
            let data;
            if (binary) {
                const bytes = new Uint8Array(raw.length);
                for (let i = 0; i < raw.length; i++) {
                    const c = raw.charCodeAt(i);
                    if (c > 255) throw new Error("Comix: binary response was text-decoded by the app");
                    bytes[i] = c;
                }
                data = bytes.buffer;
            } else {
                data = JSON.parse(raw);
                if (enc === "") lower["x-enc"] = "2";
            }
            const out = await session.secure.response({
                data: data,
                status: res.statusCode || 200,
                statusText: "",
                headers: lower,
                config: cfg,
                request: {}
            });
            let d = out && out.data !== undefined ? out.data : out;
            if (d && typeof d === "object" && !Array.isArray(d) && d.byteLength !== undefined) {
                d = comixUtf8Decode(d instanceof Uint8Array ? d : new Uint8Array(d));
            }
            if (typeof d === "string") {
                try { d = JSON.parse(d); } catch (e) { return null; }
            }
            if (!d || typeof d !== "object") return null;
            // The interceptor unwraps {status:"ok", result} on success, so put
            // the envelope back.  Error bodies are passed through untouched.
            if ((res.statusCode || 200) < 400 && d.error === undefined && d.code === undefined &&
                !(d.status === "ok" && d.result !== undefined)) {
                return { status: "ok", result: d };
            }
            return d;
        }

        try {
            return JSON.parse(raw.replace(/^\s+/, ""));
        } catch (e) {
            return null;
        }
    }

    apiError(json) {
        if (!json || typeof json !== "object") return "";
        if (json.error === "captcha_required" || json.challenge) {
            return "Comix wants a one-time human check. Tap the globe (webview) " +
                "button on the title, complete the check, then pull to refresh.";
        }
        if (this.isTokenError(json)) {
            let msg = "Comix rejected the request token (" + (json.code || json.error || "invalid") + ").";
            msg += " [v0.3.6 " + COMIX_ENV + "]";
            if (COMIX_SESSION && COMIX_SESSION.error) msg += " Key refresh failed: " + COMIX_SESSION.error;
            return msg;
        }
        if (json.error && typeof json.error === "object") {
            return "Comix API: " + (json.error.message || JSON.stringify(json.error));
        }
        if (json.error) return "Comix API: " + (json.message || json.error);
        if (json.code && json.code !== "ok") return "Comix API: " + (json.message || json.code);
        if (json.status && json.status !== "ok") return "Comix API: " + (json.message || json.status);
        return "";
    }

    // The API signals a stale signing key as invalid_token, key_retired,
    // key_expired and the like, always with a 401/403 and "token" in the text.
    isTokenError(json) {
        if (!json || typeof json !== "object") return false;
        const parts = [json.code, json.error, json.message];
        if (json.error && typeof json.error === "object") parts.push(json.error.code, json.error.message);
        for (let i = 0; i < parts.length; i++) {
            const s = typeof parts[i] === "string" ? parts[i].toLowerCase() : "";
            if (!s) continue;
            if (/token|key_|_key|kid|signature/.test(s)) return true;
        }
        return false;
    }

    async apiGet(path, params) {
        let session = await this.ensureSession();
        let req = await this.buildApiRequest(path, params, session);
        let res = await this.client.get(req.url, this.apiHeaders(req.headers));
        let json = await this.parseApiResponse(res, session, req.cfg);

        // A build rotation makes every request fail with a token error.  Drop
        // the cached bundle, load the new one, and try the request once more.
        if (json && this.isTokenError(json)) {
            COMIX_SESSION = null;
            session = await this.ensureSession();
            req = await this.buildApiRequest(path, params, session);
            res = await this.client.get(req.url, this.apiHeaders(req.headers));
            json = await this.parseApiResponse(res, session, req.cfg);
        }

        if (!json) {
            throw new Error("Comix: unreadable response (HTTP " + res.statusCode + ")");
        }
        if (typeof json.e === "string" && json.result === undefined && json.status === undefined) {
            throw new Error("Comix: could not decrypt the API response.");
        }
        const message = this.apiError(json);
        if (message) throw new Error(message);
        if (res.statusCode >= 400 && !json.result) {
            throw new Error("Comix: HTTP " + res.statusCode + " from the API");
        }
        return json;
    }

    // Runs the site's own request interceptor on an axios-shaped config and
    // turns the result into a URL (plus any headers it adds).
    async buildApiRequest(path, params, session) {
        const cfg = {
            method: "get",
            url: path,
            baseURL: this.getBaseUrl() + "/api/v1",
            params: comixNestParams(params || {}),
            headers: {}
        };
        const out = (await session.secure.request(cfg)) || cfg;
        const outParams = out.params || cfg.params;
        COMIX_LAST_TOKEN = String(outParams._ || "none") + " q=" + comixSerialize(outParams).slice(0, 80);
        const qs = comixSerialize(outParams);
        const extra = {};
        const oh = out.headers || {};
        for (const hk in oh) {
            if (typeof oh[hk] === "string") extra[hk] = oh[hk];
        }
        return {
            url: this.getBaseUrl() + "/api/v1" + path + "?" + qs,
            headers: extra,
            cfg: out
        };
    }

    listFromResult(result, base) {
        const r = result || {};
        const items = r.items || [];
        const list = [];
        for (let i = 0; i < items.length; i++) {
            const it = items[i];
            const poster = it.poster || {};
            const img = poster.large || poster.medium || "";
            list.push({
                name: it.title || "",
                imageUrl: img ? comixAbsUrl(base, img) : "",
                link: it.url || ("/title/" + it.hid)
            });
        }
        return {
            list: list,
            hasNextPage: !!(r.meta && r.meta.hasNext)
        };
    }

    async getPopular(page) {
        const base = this.getBaseUrl();
        const j = await this.apiGet("/manga", {
            limit: 100,
            page: page,
            "order[follows_total]": "desc"
        });
        return this.listFromResult(j.result, base);
    }

    async getLatestUpdates(page) {
        const base = this.getBaseUrl();
        const j = await this.apiGet("/manga", {
            limit: 100,
            page: page,
            scope: "hot",
            "order[chapter_updated_at]": "desc"
        });
        return this.listFromResult(j.result, base);
    }

    readFilters(filters) {
        const out = {
            sort: "",
            type: "",
            status: "",
            demographic: "",
            genres: [],
            contentRatings: [],
            yearFrom: "",
            yearTo: "",
            minChap: "",
            maxChap: ""
        };
        if (!filters || !filters.length) return out;
        for (let i = 0; i < filters.length; i++) {
            const f = filters[i];
            if (!f) continue;
            const name = String(f.name || "").toLowerCase();
            const values = f.values || [];
            const state = f.state;

            if (name === "sort") {
                if (values[state]) out.sort = values[state].value;
            } else if (name === "type") {
                if (values[state]) out.type = values[state].value;
            } else if (name === "status") {
                if (values[state]) out.status = values[state].value;
            } else if (name === "demographic") {
                if (values[state]) out.demographic = values[state].value;
            } else if (name === "genres" && Array.isArray(state)) {
                for (let g = 0; g < state.length; g++) {
                    if (state[g] && state[g].state) out.genres.push(state[g].value);
                }
            } else if (name === "content rating" && Array.isArray(state)) {
                for (let c = 0; c < state.length; c++) {
                    if (state[c] && state[c].state) out.contentRatings.push(state[c].value);
                }
            } else if (name === "year from") {
                out.yearFrom = state || "";
            } else if (name === "year to") {
                out.yearTo = state || "";
            } else if (name === "min chapters") {
                out.minChap = state || "";
            } else if (name === "max chapters") {
                out.maxChap = state || "";
            }
        }
        return out;
    }

    async search(query, page, filters) {
        const base = this.getBaseUrl();
        const f = this.readFilters(filters);
        const params = { limit: 100, page: page };

        const q = query ? String(query).trim() : "";
        if (q) params["keyword"] = q;

        let sort = f.sort;
        if (!sort || sort === "relevance:desc") {
            sort = q ? "relevance:desc" : "chapter_updated_at:desc";
        }
        const sp = sort.split(":");
        if (sp.length === 2) params["order[" + sp[0] + "]"] = sp[1];

        if (f.type) params["types[0]"] = f.type;
        if (f.status) params["statuses[0]"] = f.status;
        if (f.demographic) params["demographics[0]"] = f.demographic;
        if (f.genres.length) params["genres_in"] = f.genres;
        if (f.contentRatings.length) params["content_rating"] = f.contentRatings;
        if (f.yearFrom) params["year_from"] = f.yearFrom;
        if (f.yearTo) params["year_to"] = f.yearTo;
        if (f.minChap) params["min_chap"] = f.minChap;
        if (f.maxChap) params["max_chap"] = f.maxChap;

        const j = await this.apiGet("/manga", params);
        return this.listFromResult(j.result, base);
    }

    // comix.to protects its chapter/page API with a one-time Turnstile check
    // at /@waf/challenge.  When that check is pending the detail link is set to
    // the challenge page so the app's globe button can open it; unwrap the
    // `return` target before reading the manga id.
    normalizeTargetUrl(url) {
        let s = String(url || "").trim();
        const m = /[?&]return=([^&]+)/.exec(s);
        if (m) {
            try { s = decodeURIComponent(m[1]); } catch (e) { }
        }
        return s;
    }

    challengeLink(titlePath) {
        let p = String(titlePath || "").trim();
        if (!p) p = "/";
        if (p.charAt(0) !== "/") p = "/" + p;
        return "/@waf/challenge?return=" + encodeURIComponent(p);
    }

    isCaptchaError(e) {
        return !!e && /captcha_required|human check|challenge/i.test(String(e.message || e));
    }

    extractHid(url) {
        if (!url) return "";
        const s = this.normalizeTargetUrl(url);
        const m = /\/(?:title|manga)\/([^\/?#]+)/.exec(s);
        if (m) {
            const seg = m[1];
            const dash = seg.indexOf("-");
            return dash > 0 ? seg.slice(0, dash) : seg;
        }
        return s.replace(/^\/+/, "").replace(/\/+$/, "");
    }

    // Mirrors the site's chapter row: the group name when there is a group,
    // otherwise "Official" for chapters flagged isOfficial.  Leaving the
    // latter blank hid them from Mangayomi's scanlator filter.
    scanlatorFrom(ch) {
        const g = ch.group;
        if (g && g.name) return String(g.name);
        if (ch.isOfficial || ch.is_official || (g && (g.isOfficial || g.is_official))) return "Official";
        return "";
    }

    chapterFrom(ch) {
        // "Vol.5 Ch.20", as the site writes it.  Mangayomi derives each
        // chapter's identity from its name and only strips a volume written
        // "Vol.5" (no space); "Vol. 5 Chapter 20" read as chapter 5, so every
        // chapter of a volume from one group collapsed into a single entry.
        const num = ch.number;
        let name = "Ch." + num;
        if (ch.volume && Number(ch.volume) > 0) name = "Vol." + ch.volume + " " + name;
        if (ch.name) name += " - " + ch.name;
        return {
            name: name,
            url: ch.url || String(ch.id),
            dateUpload: comixParseRelativeDate(ch.createdAtFormatted),
            scanlator: this.scanlatorFrom(ch),
            isFiller: false
        };
    }

    async getDetail(url) {
        const base = this.getBaseUrl();
        const target = this.normalizeTargetUrl(url);
        const hid = this.extractHid(target);
        if (!hid) throw new Error("Comix: missing manga id");

        const j = await this.apiGet("/manga/" + encodeURIComponent(hid), {});
        const d = j.result || {};

        // A pending human check must not make the whole title fail to load.
        // Return the metadata and point the app's globe button at the challenge
        // page so the user has an obvious way to pass it.
        let chapters = [];
        let needsHumanCheck = false;
        try {
            chapters = await this.getChapters(hid, d.title || hid);
        } catch (e) {
            if (!this.isCaptchaError(e)) throw e;
            needsHumanCheck = true;
        }

        const poster = d.poster || {};
        const img = poster.large || poster.medium || "";
        const genres = [];
        const gs = d.genres || [];
        for (let i = 0; i < gs.length; i++) genres.push(gs[i].title);

        const titlePath = d.url || ("/title/" + hid);
        let description = d.synopsis || comixStripHtml(d.synopsisHtml || "");
        if (needsHumanCheck) {
            description = "Comix needs a one-time human check before it will list chapters. " +
                "Tap the globe (webview) button above, complete the check, then pull to refresh." +
                (description ? "\n\n" + description : "");
        }

        return {
            name: d.title || "",
            link: needsHumanCheck ? this.challengeLink(titlePath) : titlePath,
            imageUrl: img ? comixAbsUrl(base, img) : "",
            description: description,
            author: (d.authors || []).map(function (a) { return a.title; }).join(", "),
            artist: (d.artists || []).map(function (a) { return a.title; }).join(", "),
            status: comixStatus(d.status),
            genre: genres,
            chapters: chapters
        };
    }

    // The unfiltered chapter list ("All groups" on the site) keeps one upload
    // per chapter number, so other groups' uploads of the same chapter never
    // show up (e.g. official releases hidden behind a scanlation).  The site
    // lists those by asking for each group with group_id, so do the same and
    // merge.  The unfiltered list is still read for chapters with no group.
    async getChapters(hid, title) {
        const raw = await this.fetchChapterItems(hid, title, null);

        let groups = [];
        try {
            const gj = await this.apiGet("/manga/" + encodeURIComponent(hid) + "/groups", {});
            const r = gj.result;
            groups = Array.isArray(r) ? r : ((r && r.items) || []);
        } catch (e) {
            if (this.isCaptchaError(e)) throw e;
            groups = [];
        }
        for (let gi = 0; gi < groups.length; gi++) {
            const gid = groups[gi] && groups[gi].id;
            if (gid === undefined || gid === null) continue;
            const items = await this.fetchChapterItems(hid, title, gid);
            for (let i = 0; i < items.length; i++) raw.push(items[i]);
        }

        const seen = {};
        const merged = [];
        for (let i = 0; i < raw.length; i++) {
            const it = raw[i];
            const key = it.id !== undefined && it.id !== null ? "id:" + it.id : "url:" + (it.url || i);
            if (seen[key]) continue;
            seen[key] = true;
            merged.push(it);
        }
        // Newest first, as the app expects; same-number uploads stay together.
        merged.sort(function (a, b) {
            const na = parseFloat(a.number), nb = parseFloat(b.number);
            const va = isNaN(na) ? -1 : na, vb = isNaN(nb) ? -1 : nb;
            if (vb !== va) return vb - va;
            const ga = a.group && a.group.name ? String(a.group.name) : "";
            const gb = b.group && b.group.name ? String(b.group.name) : "";
            return ga < gb ? -1 : (ga > gb ? 1 : 0);
        });

        const chapters = [];
        for (let i = 0; i < merged.length; i++) chapters.push(this.chapterFrom(merged[i]));
        return chapters;
    }

    async fetchChapterItems(hid, title, groupId) {
        const out = [];
        let page = 1;
        let guard = 0;
        while (guard++ < 60) {
            let cj;
            try {
                const params = {
                    limit: 100,
                    page: page,
                    "order[number]": "desc"
                };
                if (groupId !== null && groupId !== undefined) params.group_id = groupId;
                cj = await this.apiGet("/manga/" + encodeURIComponent(hid) + "/chapters", params);
            } catch (e) {
                if (this.isCaptchaError(e)) {
                    throw new Error("Comix: could not load the chapter list for \"" +
                        (title || hid) + "\". Comix wants a one-time human check. " +
                        "Tap the globe (webview) button on the title, complete the check, " +
                        "then pull to refresh.");
                }
                throw new Error("Comix: could not load the chapter list for \"" +
                    (title || hid) + "\". " + e.message);
            }
            const r = cj.result || {};
            const items = r.items || [];
            for (let i = 0; i < items.length; i++) out.push(items[i]);
            if (!items.length || !r.meta || !r.meta.hasNext) break;
            page++;
        }
        return out;
    }

    async getPageList(url) {
        const s = String(url || "").trim();
        let id = "";
        // Chapter URLs end in /{chapterId}-chapter-{number}, so anchor the
        // match to the end of the path.  A slug that itself contains
        // "-chapter-" must not win.
        let m = /(\d+)-chapter-[^\/?#]*\/?(?:[?#]|$)/.exec(s);
        if (m) id = m[1];
        if (!id) {
            const parts = s.split("/");
            for (let i = parts.length - 1; i >= 0; i--) {
                if (/^\d+$/.test(parts[i])) {
                    id = parts[i];
                    break;
                }
            }
        }
        if (!id && /^\d+$/.test(s)) id = s;
        if (!id) throw new Error("Comix: cannot find chapter id in " + url);

        let j;
        try {
            j = await this.apiGet("/chapters/" + id, {});
        } catch (e) {
            if (this.isCaptchaError(e)) {
                throw new Error("Comix wants a human check before it shows this chapter's " +
                    "pages. In the reader, tap the globe (webview) button to open this " +
                    "chapter on the site, complete the check if it appears, then tap the " +
                    "next or previous chapter there so the app saves the pass. Close the " +
                    "webview and reopen the chapter. If the pages still do not load, the site " +
                    "only serves them to its own reader: read this chapter in the webview.");
            }
            throw e;
        }
        return this.pagesFromResult(j.result || {});
    }

    // result.pages is { baseUrl, items: [{ url, width, height }], alt, alt2,
    // node | alt_node } (or a bare items array).  Each item.url is a path
    // relative to pages.baseUrl, the image CDN: the site's reader builds
    // pages.baseUrl + item.url.  Resolving it against comix.to (as before)
    // produced URLs that do not exist.
    pagesFromResult(result) {
        const raw = result.pages;
        const p = Array.isArray(raw) ? { items: raw } : (raw || {});
        const items = p.items || [];
        const cdnBase = typeof p.baseUrl === "string" ? p.baseUrl.trim() : "";
        const siteBase = this.getBaseUrl();
        const headers = this.getHeaders();
        const pages = [];
        for (let i = 0; i < items.length; i++) {
            const it = items[i];
            const path = it && (typeof it === "string" ? it : it.url);
            if (!path) continue;
            pages.push({ url: comixPageUrl(cdnBase, siteBase, String(path).trim()), headers: headers });
        }
        return pages;
    }

    getFilterList() {
        const sorts = [
            ["Best match", "relevance:desc"],
            ["Latest update", "chapter_updated_at:desc"],
            ["Recently added", "created_at:desc"],
            ["Title (A-Z)", "title:asc"],
            ["Title (Z-A)", "title:desc"],
            ["Year (newest)", "year:desc"],
            ["Year (oldest)", "year:asc"],
            ["Highest rated", "score:desc"],
            ["Most viewed - 7 days", "views_7d:desc"],
            ["Most viewed - 30 days", "views_30d:desc"],
            ["Most viewed - 90 days", "views_90d:desc"],
            ["Most viewed - all time", "views_total:desc"],
            ["Most followed", "follows_total:desc"]
        ];
        const sortValues = [];
        for (let i = 0; i < sorts.length; i++) sortValues.push(comixSelectOption(sorts[i][0], sorts[i][1]));

        const genreList = [
            ["Action", "6"], ["Adult", "87264"], ["Adventure", "7"],
            ["Boys Love", "8"], ["Comedy", "9"], ["Crime", "10"],
            ["Drama", "11"], ["Ecchi", "87265"], ["Fantasy", "12"],
            ["Girls Love", "13"], ["Harem", "40"], ["Hentai", "87266"],
            ["Historical", "14"], ["Horror", "15"], ["Isekai", "16"],
            ["Magical Girls", "17"], ["Mature", "87267"], ["Mecha", "18"],
            ["Medical", "19"], ["Mystery", "20"], ["Philosophical", "21"],
            ["Psychological", "22"], ["Romance", "23"], ["Sci-Fi", "24"],
            ["Slice of Life", "25"], ["Smut", "87268"], ["Sports", "26"],
            ["Superhero", "27"], ["Thriller", "28"], ["Tragedy", "29"],
            ["Wuxia", "30"]
        ];
        const genreChecks = [];
        for (let i = 0; i < genreList.length; i++) genreChecks.push(comixCheckBox(genreList[i][0], genreList[i][1]));

        return [
            {
                type: "header",
                type_name: "HeaderFilter",
                name: "Comix filters"
            },
            {
                type: "select",
                type_name: "SelectFilter",
                name: "Sort",
                state: 0,
                values: sortValues
            },
            {
                type: "select",
                type_name: "SelectFilter",
                name: "Type",
                state: 0,
                values: [
                    comixSelectOption("Any", ""),
                    comixSelectOption("Manga", "manga"),
                    comixSelectOption("Manhwa", "manhwa"),
                    comixSelectOption("Manhua", "manhua"),
                    comixSelectOption("Other", "other")
                ]
            },
            {
                type: "group",
                type_name: "GroupFilter",
                name: "Genres",
                state: genreChecks
            },
            {
                type: "select",
                type_name: "SelectFilter",
                name: "Demographic",
                state: 0,
                values: [
                    comixSelectOption("Any", ""),
                    comixSelectOption("Shounen", "2"),
                    comixSelectOption("Shoujo", "1"),
                    comixSelectOption("Seinen", "4"),
                    comixSelectOption("Josei", "3")
                ]
            },
            {
                type: "select",
                type_name: "SelectFilter",
                name: "Status",
                state: 0,
                values: [
                    comixSelectOption("Any", ""),
                    comixSelectOption("Releasing", "releasing"),
                    comixSelectOption("Finished", "finished"),
                    comixSelectOption("On hiatus", "on_hiatus"),
                    comixSelectOption("Discontinued", "discontinued"),
                    comixSelectOption("Not yet released", "not_yet_released")
                ]
            },
            {
                type: "group",
                type_name: "GroupFilter",
                name: "Content rating",
                state: [
                    comixCheckBox("Safe", "safe"),
                    comixCheckBox("Suggestive", "suggestive"),
                    comixCheckBox("Erotica", "erotica"),
                    comixCheckBox("Pornographic", "pornographic")
                ]
            },
            {
                type: "text",
                type_name: "TextFilter",
                name: "Year from",
                state: ""
            },
            {
                type: "text",
                type_name: "TextFilter",
                name: "Year to",
                state: ""
            },
            {
                type: "text",
                type_name: "TextFilter",
                name: "Min chapters",
                state: ""
            },
            {
                type: "text",
                type_name: "TextFilter",
                name: "Max chapters",
                state: ""
            }
        ];
    }

    getSourcePreferences() {
        return [{
            key: "domain_url",
            editTextPreference: {
                title: "Override base URL",
                summary: "https://comix.li",
                value: "https://comix.li",
                dialogTitle: "Base URL",
                dialogMessage: "Official domains: comix.li, comix.st, comix.ws " +
                    "(mycomix.info lists the current ones)."
            }
        }, {
            key: "cookie",
            editTextPreference: {
                title: "Optional Cookie header",
                summary: "Only needed if the in-app webview cannot pass the human check",
                value: "",
                dialogTitle: "Cookie header",
                dialogMessage: "Normally leave this empty: tap the globe (webview) button " +
                    "on a title, complete the check there, and the app stores the cookie. " +
                    "If you instead passed the check in an external browser, paste that " +
                    "browser's Cookie header here and its User-Agent below."
            }
        }, {
            key: "user_agent",
            editTextPreference: {
                title: "Optional User-Agent",
                summary: "Only needed with a pasted Cookie header",
                value: "",
                dialogTitle: "User-Agent",
                dialogMessage: "Leave empty to let the app use its webview User-Agent " +
                    "together with the stored cookie. Set this only when you paste a " +
                    "cookie from an external browser, and use that same browser's " +
                    "User-Agent so the two match."
            }
        }];
    }
}
