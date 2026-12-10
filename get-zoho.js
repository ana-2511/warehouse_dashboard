// Reads the "Pending Outgoings" report from the Ergode WMS Zoho Creator app
// and returns summary counts for the dashboard.
//
// Netlify environment variables (Project configuration -> Environment variables):
//   ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN   (required, from api-console.zoho.com)
//   ZOHO_ACCOUNTS_URL   optional, default https://accounts.zoho.com
//   ZOHO_API_DOMAIN     optional, default https://www.zohoapis.com
//   ZOHO_OWNER          optional, default jayesh.p_ergodeinc
//   ZOHO_APP            optional, default ergode-wms
//   ZOHO_REPORT         optional, default Pending_Outgoings
//   ZOHO_DEPARTMENT     optional, default VVI_FBM
//   ZOHO_TIMEZONE       optional, default Asia/Kolkata (what "today" means for ageing)

const CFG = {
  accounts: process.env.ZOHO_ACCOUNTS_URL || "https://accounts.zoho.com",
  api: process.env.ZOHO_API_DOMAIN || "https://www.zohoapis.com",
  owner: process.env.ZOHO_OWNER || "jayesh.p_ergodeinc",
  app: process.env.ZOHO_APP || "ergode-wms",
  report: process.env.ZOHO_REPORT || "Pending_Outgoings",
  department: process.env.ZOHO_DEPARTMENT || "VVI_FBM",
  tz: process.env.ZOHO_TIMEZONE || "Asia/Kolkata",
};

// Ageing ranges (non-overlapping, each order counted once): 1-3, 4-5, 6-15, 16-30, 30+ days
const AGEING = [
  { key: "d1_3", label: "1 to 3 days", test: d => d <= 3 },   // includes orders requested today
  { key: "d4_5", label: "4 to 5 days", test: d => d >= 4 && d <= 5 },
  { key: "d6_15", label: "6 to 15 days", test: d => d >= 6 && d <= 15 },
  { key: "d16_30", label: "16 to 30 days", test: d => d >= 16 && d <= 30 },
  { key: "d30p", label: "More than 30 days", test: d => d > 30 },
];

let tokenCache = { token: null, expires: 0 };

async function getAccessToken() {
  if (tokenCache.token && Date.now() < tokenCache.expires) return tokenCache.token;
  const body = new URLSearchParams({
    refresh_token: process.env.ZOHO_REFRESH_TOKEN,
    client_id: process.env.ZOHO_CLIENT_ID,
    client_secret: process.env.ZOHO_CLIENT_SECRET,
    grant_type: "refresh_token",
  });
  const res = await fetch(`${CFG.accounts}/oauth/v2/token`, { method: "POST", body });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error("Zoho token refresh failed: " + (data.error || res.status));
  }
  tokenCache = { token: data.access_token, expires: Date.now() + ((data.expires_in || 3600) - 120) * 1000 };
  return data.access_token;
}

async function fetchAllRecords(token) {
  const url = `${CFG.api}/creator/v2.1/data/${CFG.owner}/${CFG.app}/report/${CFG.report}?max_records=1000`;
  const records = [];
  let cursor = null;
  for (let page = 0; page < 20; page++) {
    const headers = { Authorization: `Zoho-oauthtoken ${token}` };
    if (cursor) headers.record_cursor = cursor;
    const res = await fetch(url, { headers });
    if (res.status === 204) break; // no records
    const data = await res.json();
    if (!res.ok || (data.code && data.code !== 3000)) {
      throw new Error("Zoho report fetch failed: " + (data.message || data.code || res.status));
    }
    records.push(...(data.data || []));
    cursor = res.headers.get("record_cursor");
    if (!cursor) break;
  }
  return records;
}

// --- helpers to read fields without depending on exact link names ---
function text(v) {
  if (v == null) return "";
  if (Array.isArray(v)) return v.map(text).join(", ");
  if (typeof v === "object") return String(v.display_value ?? v.zc_display_value ?? v.value ?? "");
  return String(v);
}
function pick(rec, names) {
  const keys = Object.keys(rec);
  for (const n of names) {
    const k = keys.find(k => k.toLowerCase() === n.toLowerCase());
    if (k) return rec[k];
  }
  for (const n of names) {
    const k = keys.find(k => k.toLowerCase().replace(/[^a-z]/g, "").includes(n.toLowerCase().replace(/[^a-z]/g, "")));
    if (k) return rec[k];
  }
  return undefined;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function parseZohoDate(s) {
  s = String(s || "").trim();
  let m = s.match(/^(\d{1,2})[-\/ ]([A-Za-z]{3})[A-Za-z]*[-\/ ](\d{4})/); // 06-Oct-2026
  if (m && MONTHS[m[2].toLowerCase()] !== undefined) return Date.UTC(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); // 2026-10-06
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); // 10/06/2026 (M/D/Y)
  if (m) return Date.UTC(+m[3], +m[1] - 1, +m[2]);
  return null;
}
function todayUTCInTz(tz) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date()).split("-").map(Number);
  return Date.UTC(parts[0], parts[1] - 1, parts[2]);
}

function summarise(records) {
  const today = todayUTCInTz(CFG.tz);
  const dept = CFG.department.toLowerCase();
  const rows = records.filter(r => text(pick(r, ["Department"])).toLowerCase().includes(dept));

  const byType = {};
  const ageing = Object.fromEntries(AGEING.map(a => [a.key, 0]));
  let undated = 0;

  for (const r of rows) {
    const type = text(pick(r, ["Outgoing_Type", "OutgoingType", "Type"])).trim() || "Unspecified";
    byType[type] = (byType[type] || 0) + 1;

    const d = parseZohoDate(text(pick(r, ["Requested_Date", "RequestedDate"])));
    if (d == null) { undated++; continue; }
    const days = Math.floor((today - d) / 86400000);
    const bucket = AGEING.find(a => a.test(days));
    if (bucket) ageing[bucket.key]++;
  }

  const count = name => Object.entries(byType)
    .filter(([k]) => k.toLowerCase().replace(/\s+/g, "") === name)
    .reduce((s, [, v]) => s + v, 0);

  return {
    total: rows.length,
    newOrder: count("neworder"),
    shipBack: count("shipback"),
    others: rows.length - count("neworder") - count("shipback"),
    byType,
    ageing: AGEING.map(a => ({ key: a.key, label: a.label, count: ageing[a.key] })),
    undated,
    department: CFG.department,
    asOf: new Date().toISOString(),
  };
}

// ---- CSV export of the VVI_FBM pending outgoing rows (?format=csv) ----
function ageInfo(r, today) {
  const d = parseZohoDate(text(pick(r, ["Requested_Date", "RequestedDate"])));
  if (d == null) return { days: "", range: "No requested date" };
  const days = Math.floor((today - d) / 86400000);
  const b = AGEING.find(a => a.test(days));
  return { days, range: b ? b.label : "" };
}
function csvCell(v) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCSV(records) {
  const today = todayUTCInTz(CFG.tz);
  const dept = CFG.department.toLowerCase();
  const rows = records.filter(r => text(pick(r, ["Department"])).toLowerCase().includes(dept));
  const cols = [];
  for (const r of rows) for (const k of Object.keys(r)) if (k !== "ID" && !cols.includes(k)) cols.push(k);
  const header = [...cols.map(c => c.replace(/_/g, " ")), "Days Pending", "Ageing Range"];
  const lines = [header.map(csvCell).join(",")];
  // oldest first, so the most delayed orders are at the top
  const withAge = rows.map(r => ({ r, a: ageInfo(r, today) }))
    .sort((x, y) => (y.a.days === "" ? -1 : y.a.days) - (x.a.days === "" ? -1 : x.a.days));
  for (const { r, a } of withAge) {
    lines.push([...cols.map(c => text(r[c])), a.days, a.range].map(csvCell).join(","));
  }
  return "﻿" + lines.join("\r\n"); // BOM so Excel opens it with the right encoding
}

exports.handler = async function (event) {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  const wantCSV = ((event && event.queryStringParameters) || {}).format === "csv";
  if (!process.env.ZOHO_CLIENT_ID || !process.env.ZOHO_CLIENT_SECRET || !process.env.ZOHO_REFRESH_TOKEN) {
    return { statusCode: 500, headers, body: JSON.stringify({ error: "Zoho API credentials are not configured in environment variables." }) };
  }
  try {
    const token = await getAccessToken();
    const records = await fetchAllRecords(token);
    if (wantCSV) {
      const stamp = new Intl.DateTimeFormat("en-CA", { timeZone: CFG.tz }).format(new Date());
      return {
        statusCode: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="zoho-pending-outgoing-${CFG.department}-${stamp}.csv"`,
          "Cache-Control": "no-store",
        },
        body: toCSV(records),
      };
    }
    return { statusCode: 200, headers, body: JSON.stringify(summarise(records)) };
  } catch (err) {
    return { statusCode: 502, headers, body: JSON.stringify({ error: err.message }) };
  }
};

// exported for local testing
exports._summarise = summarise;
exports._toCSV = toCSV;
