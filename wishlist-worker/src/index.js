const firebaseJwksUrl = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const oauthTokenUrl = "https://oauth2.googleapis.com/token";
const firestoreApiRoot = "https://firestore.googleapis.com/v1";
const firestoreScope = "https://www.googleapis.com/auth/datastore";
const maxRequestBytes = 128 * 1024;

let cachedFirebaseKeys = null;
let cachedFirebaseKeysUntil = 0;
let cachedServiceAccountEmail = "";
let cachedServiceAccountKeyPem = "";
let cachedServiceAccountKeyPromise = null;
let cachedFirestoreAccessToken = "";
let cachedFirestoreAccessTokenUntil = 0;

class WishlistError extends Error {
  constructor(code, message, httpStatus = 500) {
    super(message);
    this.name = "WishlistError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

class FirestoreError extends Error {
  constructor(httpStatus, status, message) {
    super(message || "Firestore request failed.");
    this.name = "FirestoreError";
    this.httpStatus = httpStatus;
    this.status = status || "UNKNOWN";
  }
}

function jsonResponse(request, env, body, status = 200) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Vary: "Origin",
  });
  const origin = request.headers.get("Origin");
  if (origin && getAllowedOrigins(env).has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    headers.set("Access-Control-Max-Age", "86400");
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function getAllowedOrigins(env) {
  return new Set((env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean));
}

function getRequestOriginError(request, env) {
  const origin = request.headers.get("Origin");
  return origin && !getAllowedOrigins(env).has(origin)
    ? new WishlistError("permission-denied", "This website is not allowed to use myWishlist.", 403)
    : null;
}

function base64UrlDecode(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function base64UrlEncode(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
  }
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function refreshFirebaseKeys() {
  const now = Date.now();
  let response;
  try {
    response = await fetch(firebaseJwksUrl, { headers: { Accept: "application/json" } });
  } catch {
    throw new WishlistError("unavailable", "Sign-in verification is temporarily unavailable. Try again.", 503);
  }
  if (!response.ok) throw new WishlistError("unavailable", "Sign-in verification is temporarily unavailable. Try again.", 503);
  const result = await response.json();
  if (!Array.isArray(result.keys)) throw new WishlistError("unavailable", "Sign-in verification is temporarily unavailable. Try again.", 503);
  cachedFirebaseKeys = result.keys;
  const maxAge = Number(response.headers.get("Cache-Control")?.match(/max-age=(\d+)/i)?.[1] ?? 3600);
  cachedFirebaseKeysUntil = now + Math.max(60, Math.min(maxAge, 86400)) * 1000;
}

async function firebaseSigningKey(kid) {
  if (!cachedFirebaseKeys || cachedFirebaseKeysUntil <= Date.now()) await refreshFirebaseKeys();
  let jwk = cachedFirebaseKeys.find((key) => key.kid === kid && key.kty === "RSA" && (!key.alg || key.alg === "RS256"));
  if (!jwk) {
    await refreshFirebaseKeys();
    jwk = cachedFirebaseKeys.find((key) => key.kid === kid && key.kty === "RSA" && (!key.alg || key.alg === "RS256"));
  }
  if (!jwk) throw new WishlistError("unauthenticated", "Your sign-in session is invalid. Sign in again.", 401);
  try {
    return await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch {
    throw new WishlistError("unavailable", "Sign-in verification is temporarily unavailable. Try again.", 503);
  }
}

async function verifyFirebaseIdToken(request, projectId) {
  const authorization = request.headers.get("Authorization") || "";
  const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
  if (!tokenMatch) throw new WishlistError("unauthenticated", "Sign in to use myWishlist.", 401);
  const pieces = tokenMatch[1].split(".");
  if (pieces.length !== 3) throw new WishlistError("unauthenticated", "Your sign-in session is invalid. Sign in again.", 401);

  let header;
  let claims;
  let signature;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlDecode(pieces[0])));
    claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(pieces[1])));
    signature = base64UrlDecode(pieces[2]);
  } catch {
    throw new WishlistError("unauthenticated", "Your sign-in session is invalid. Sign in again.", 401);
  }

  const now = Math.floor(Date.now() / 1000);
  if (header.alg !== "RS256" || typeof header.kid !== "string"
    || claims.iss !== `https://securetoken.google.com/${projectId}`
    || claims.aud !== projectId
    || typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 128
    || !Number.isFinite(claims.exp) || claims.exp <= now
    || !Number.isFinite(claims.iat) || claims.iat > now + 60
    || !Number.isFinite(claims.auth_time) || claims.auth_time > now + 60
    || claims.email_verified !== true) {
    throw new WishlistError("unauthenticated", "Sign in with a verified email to use myWishlist.", 401);
  }

  const key = await firebaseSigningKey(header.kid);
  const signedContent = new TextEncoder().encode(`${pieces[0]}.${pieces[1]}`);
  const isValid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signedContent);
  if (!isValid) throw new WishlistError("unauthenticated", "Your sign-in session is invalid. Sign in again.", 401);
  return { uid: claims.sub, email: typeof claims.email === "string" ? claims.email : "", name: typeof claims.name === "string" ? claims.name : "" };
}

function decodePem(pem) {
  const base64 = pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function serviceAccountAccessToken(env) {
  if (cachedFirestoreAccessToken && cachedFirestoreAccessTokenUntil > Date.now() + 60_000) {
    return cachedFirestoreAccessToken;
  }

  let serviceAccount;
  try {
    serviceAccount = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON || "");
  } catch {
    throw new WishlistError("failed-precondition", "The myWishlist server is missing its Firestore credentials.", 500);
  }
  if (typeof serviceAccount.client_email !== "string" || typeof serviceAccount.private_key !== "string"
    || serviceAccount.project_id !== env.FIREBASE_PROJECT_ID) {
    throw new WishlistError("failed-precondition", "The myWishlist server is missing its Firestore credentials.", 500);
  }

  if (cachedServiceAccountEmail !== serviceAccount.client_email || cachedServiceAccountKeyPem !== serviceAccount.private_key) {
    cachedServiceAccountEmail = serviceAccount.client_email;
    cachedServiceAccountKeyPem = serviceAccount.private_key;
    cachedServiceAccountKeyPromise = crypto.subtle.importKey(
      "pkcs8",
      decodePem(serviceAccount.private_key),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
    cachedFirestoreAccessToken = "";
    cachedFirestoreAccessTokenUntil = 0;
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64UrlEncode(JSON.stringify({
    iss: serviceAccount.client_email,
    scope: firestoreScope,
    aud: oauthTokenUrl,
    iat: issuedAt,
    exp: issuedAt + 3600,
  }));
  const content = `${header}.${claims}`;
  const signingKey = await cachedServiceAccountKeyPromise;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signingKey, new TextEncoder().encode(content));
  const assertion = `${content}.${base64UrlEncode(new Uint8Array(signature))}`;

  let response;
  try {
    response = await fetch(oauthTokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }),
    });
  } catch {
    throw new WishlistError("unavailable", "The wishlist database is temporarily unavailable. Try again.", 503);
  }
  const tokenResponse = await response.json().catch(() => null);
  if (!response.ok || typeof tokenResponse?.access_token !== "string") {
    console.error("[myWishlist] Firestore authorization failed", response.status);
    throw new WishlistError("unavailable", "The wishlist database is temporarily unavailable. Contact the administrator.", 503);
  }
  cachedFirestoreAccessToken = tokenResponse.access_token;
  cachedFirestoreAccessTokenUntil = Date.now() + Math.max(60, Number(tokenResponse.expires_in) || 3600) * 1000;
  return cachedFirestoreAccessToken;
}

async function parseJsonResponse(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }
}

function responseRecords(result) {
  if (Array.isArray(result)) return result;
  return result && typeof result === "object" ? [result] : [];
}

class FirestoreClient {
  constructor(env) {
    if (!env.FIREBASE_PROJECT_ID || !env.FIRESTORE_DATABASE_ID) {
      throw new WishlistError("failed-precondition", "The myWishlist server is not configured.", 500);
    }
    this.env = env;
    this.resource = `projects/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/databases/${encodeURIComponent(env.FIRESTORE_DATABASE_ID)}/documents`;
    this.base = `${firestoreApiRoot}/${this.resource}`;
  }

  documentName(path) {
    return `${this.resource}/${path}`;
  }

  async request(suffix, body) {
    const token = await serviceAccountAccessToken(this.env);
    let response;
    try {
      response = await fetch(`${this.base}${suffix}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new WishlistError("unavailable", "The wishlist database is temporarily unavailable. Try again.", 503);
    }
    const result = await parseJsonResponse(response);
    if (!response.ok) {
      throw new FirestoreError(response.status, result?.error?.status, result?.error?.message);
    }
    return result;
  }

  async get(path, transaction) {
    const result = await this.batchGet([path], transaction);
    return result.get(path) ?? null;
  }

  async batchGet(paths, transaction) {
    if (!paths.length) return new Map();
    const result = await this.request(":batchGet", {
      documents: paths.map((path) => this.documentName(path)),
      ...(transaction ? { transaction } : {}),
    });
    const records = responseRecords(result);
    const documents = new Map();
    for (const record of records) {
      const name = record.found?.name || record.missing;
      const prefix = `${this.resource}/`;
      if (typeof name !== "string" || !name.startsWith(prefix)) continue;
      const path = name.slice(prefix.length);
      documents.set(path, record.found ? decodeFirestoreDocument(record.found) : null);
    }
    return documents;
  }

  async queryUsersByDivision(transaction) {
    const result = await this.request(":runQuery", {
      structuredQuery: {
        from: [{ collectionId: "users" }],
        where: {
          fieldFilter: {
            field: { fieldPath: "division" },
            op: "EQUAL",
            value: { stringValue: "Field Operations Division" },
          },
        },
      },
      ...(transaction ? { transaction } : {}),
    });
    return responseRecords(result)
      .filter((item) => item.document)
      .map((item) => decodeFirestoreDocument(item.document));
  }

  async queryCollection(collectionId, filters = [], transaction) {
    const structuredQuery = { from: [{ collectionId }] };
    if (filters.length === 1) {
      structuredQuery.where = { fieldFilter: {
        field: { fieldPath: filters[0].field },
        op: filters[0].op || "EQUAL",
        value: encodeFirestoreValue(filters[0].value),
      } };
    } else if (filters.length > 1) {
      structuredQuery.where = { compositeFilter: {
        op: "AND",
        filters: filters.map((filter) => ({ fieldFilter: {
          field: { fieldPath: filter.field },
          op: filter.op || "EQUAL",
          value: encodeFirestoreValue(filter.value),
        } })),
      } };
    }
    const result = await this.request(":runQuery", {
      structuredQuery,
      ...(transaction ? { transaction } : {}),
    });
    return responseRecords(result)
      .filter((item) => item.document)
      .map((item) => decodeFirestoreDocument(item.document));
  }

  async beginTransaction() {
    const result = await this.request(":beginTransaction", { options: { readWrite: {} } });
    if (typeof result?.transaction !== "string") throw new WishlistError("internal", "Could not start the wishlist transaction.");
    return result.transaction;
  }

  async commit(transaction, writes) {
    return this.request(":commit", { writes, transaction });
  }

  async rollback(transaction) {
    return this.request(":rollback", { transaction });
  }
}

function decodeFirestoreValue(value) {
  if (Object.prototype.hasOwnProperty.call(value, "nullValue")) return null;
  if (Object.prototype.hasOwnProperty.call(value, "stringValue")) return value.stringValue;
  if (Object.prototype.hasOwnProperty.call(value, "booleanValue")) return value.booleanValue;
  if (Object.prototype.hasOwnProperty.call(value, "integerValue")) return Number(value.integerValue);
  if (Object.prototype.hasOwnProperty.call(value, "doubleValue")) return Number(value.doubleValue);
  if (Object.prototype.hasOwnProperty.call(value, "timestampValue")) return value.timestampValue;
  if (Object.prototype.hasOwnProperty.call(value, "referenceValue")) return value.referenceValue;
  if (Object.prototype.hasOwnProperty.call(value, "bytesValue")) return value.bytesValue;
  if (Object.prototype.hasOwnProperty.call(value, "geoPointValue")) return value.geoPointValue;
  if (value.arrayValue) return (value.arrayValue.values || []).map(decodeFirestoreValue);
  if (value.mapValue) return decodeFirestoreFields(value.mapValue.fields || {});
  return null;
}

function decodeFirestoreFields(fields) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decodeFirestoreValue(value)]));
}

function decodeFirestoreDocument(document) {
  const path = document.name.split("/documents/").at(-1) || "";
  return { ...decodeFirestoreFields(document.fields || {}), id: path.split("/").at(-1) || "" };
}

function encodeFirestoreValue(value) {
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeFirestoreValue) } };
  if (typeof value === "object") return { mapValue: { fields: encodeFirestoreFields(value) } };
  throw new WishlistError("invalid-argument", "A wishlist value could not be saved.", 400);
}

function encodeFirestoreFields(fields) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, encodeFirestoreValue(value)]));
}

function writeDocument(db, path, value, exists) {
  return {
    update: { name: db.documentName(path), fields: encodeFirestoreFields(value) },
    ...(exists === undefined ? {} : { currentDocument: { exists } }),
  };
}

function patchDocument(db, path, value, fieldPaths, exists = true) {
  return {
    update: { name: db.documentName(path), fields: encodeFirestoreFields(value) },
    updateMask: { fieldPaths },
    currentDocument: { exists },
  };
}

async function runTransaction(db, operation) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const transaction = await db.beginTransaction();
    try {
      const prepared = await operation(transaction);
      await db.commit(transaction, prepared.writes);
      return prepared.result;
    } catch (cause) {
      await db.rollback(transaction).catch(() => {});
      if (attempt < 4 && cause instanceof FirestoreError && (cause.httpStatus === 409 || cause.status === "ABORTED")) continue;
      throw cause;
    }
  }
  throw new WishlistError("aborted", "The wishlist changed while the request was being saved. Please retry.", 409);
}

function isWishlistProfile(profile) {
  if (!profile || profile.emailVerified !== true || ![undefined, null, "Approved"].includes(profile.accountStatus)) return false;
  if (profile.accountRole === "regular") {
    return profile.office === "Division"
      && profile.division === "Field Operations Division"
      && ["AGRISTAT", "AMIA", "DRRM"].includes(profile.unit);
  }
  return profile.accountRole === "admin"
    && profile.office === "Division"
    && profile.division === "Field Operations Division"
    && profile.unit === "Field Operations Division"
    && profile.designation === "AGRISTAT/DRRM/AMIA Project Leader";
}

async function requireWishlistUser(db, request, projectId) {
  const identity = await verifyFirebaseIdToken(request, projectId);
  const profile = await db.get(`users/${identity.uid}`);
  if (!isWishlistProfile(profile)) {
    throw new WishlistError("permission-denied", "myWishlist is available to approved FOD AGRISTAT, AMIA, and DRRM regular users and the FOD Project Leader admin.", 403);
  }
  return { uid: identity.uid, profile };
}

async function getWishlistParticipants(db, transaction) {
  return (await db.queryUsersByDivision(transaction))
    .filter((profile) => isWishlistProfile(profile))
    .map((profile) => profile.id)
    .sort((first, second) => first.localeCompare(second));
}

function requiredText(value, field, maxLength) {
  if (typeof value !== "string" || !value.trim()) {
    throw new WishlistError("invalid-argument", `${field} is required.`, 400);
  }
  const text = value.trim();
  if (text.length > maxLength) throw new WishlistError("invalid-argument", `${field} must be between 1 and ${maxLength} characters.`, 400);
  return text;
}

function optionalText(value, field, maxLength) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.trim().length > maxLength) {
    throw new WishlistError("invalid-argument", `${field} is invalid.`, 400);
  }
  return value.trim();
}

function requiredNtaText(value, field, maxLength) {
  if (typeof value !== "string") throw new WishlistError("invalid-argument", `${field} is required.`, 400);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) {
    throw new WishlistError("invalid-argument", `${field} must be between 1 and ${maxLength} characters.`, 400);
  }
  return normalized;
}

function ntaProfileDesignation(value, requested) {
  return typeof value === "string" && value.split(";").map((entry) => entry.trim()).includes(requested);
}

function ntaAccountDesignation(value) {
  if (ntaProfileDesignation(value, "Chief")) return "Chief";
  if (ntaProfileDesignation(value, "OIC")) return "OIC";
  return "";
}

function ntaOwnerScope(profile) {
  const version = Number.isFinite(profile.profileFieldsVersion) ? profile.profileFieldsVersion : 0;
  if (version >= 4) {
    const office = typeof profile.office === "string" ? profile.office.trim() : "";
    const division = typeof profile.division === "string" ? profile.division.trim() : "";
    const unit = typeof profile.unit === "string" ? profile.unit.trim() : "";
    return office === "Division" && division === "Field Operations Division" && ["AGRISTAT", "AMIA", "DRRM"].includes(unit)
      ? { office, division, unit }
      : null;
  }

  const rawOffice = (version >= 2
    ? (typeof profile.office === "string" && profile.office.trim()) || profile.projectProgram
    : profile.projectProgram || profile.unit || profile.office);
  const officeText = typeof rawOffice === "string" ? rawOffice.trim() : "";
  const office = officeText === "Field Operations Division (ILD)"
    || ["AGRISTAT", "AMIA", "DRRM"].includes(officeText.toUpperCase())
    || /^FOD-/i.test(officeText)
    ? "Field Operations Division"
    : officeText;
  let rawAssignment = version >= 3
    ? profile.assignment
    : version === 2
      ? (profile.projectProgram || profile.unit)
      : (profile.unit || profile.office || profile.projectProgram);
  let assignment = typeof rawAssignment === "string" ? rawAssignment.trim() : "";
  if (assignment === "AGRISTAT-AMIA-DRRM") assignment = "";
  if (/^FOD-(AGRISTAT|AMIA|DRRM)$/i.test(assignment)) assignment = assignment.slice(4).toUpperCase();
  if (office === "Field Operations Division" && ["AGRISTAT", "AMIA", "DRRM"].includes(assignment)) {
    return { office: "Division", division: "Field Operations Division", unit: assignment };
  }
  if (office === "Division" && ["AGRISTAT", "AMIA", "DRRM"].includes(assignment)) {
    return { office: "Division", division: "Field Operations Division", unit: assignment };
  }
  if (office === "Regional Field Office" && assignment === "DRRM") {
    return { office: "Division", division: "Field Operations Division", unit: assignment };
  }
  return null;
}

function ntaApproverProfile(account, designation) {
  return typeof account?.accountRole === "string"
    && account.accountRole.toLowerCase() === "admin"
    && [undefined, null, "Approved"].includes(account.accountStatus)
    && account.office === "Division"
    && account.division === "Field Operations Division"
    && account.unit === "Field Operations Division"
    && ntaProfileDesignation(account.designation, designation);
}

function normalizeNtaBatches(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) {
    throw new WishlistError("invalid-argument", "At least one valid NTA schedule is required.", 400);
  }
  return value.map((batch, index) => {
    if (!batch || typeof batch !== "object" || Array.isArray(batch)) {
      throw new WishlistError("invalid-argument", `Schedule ${index + 1} is invalid.`, 400);
    }
    if (batch.venueType !== "physical" && batch.venueType !== "virtual") {
      throw new WishlistError("invalid-argument", `Schedule ${index + 1} has an invalid venue type.`, 400);
    }
    if (!Array.isArray(batch.attendees) || batch.attendees.length === 0 || batch.attendees.length > 200) {
      throw new WishlistError("invalid-argument", `Schedule ${index + 1} needs at least one attendee.`, 400);
    }
    const attendees = batch.attendees.map((attendee, attendeeIndex) => {
      if (!attendee || typeof attendee !== "object" || Array.isArray(attendee)) {
        throw new WishlistError("invalid-argument", `Attendee ${attendeeIndex + 1} in schedule ${index + 1} is invalid.`, 400);
      }
      return {
        name: requiredNtaText(attendee.name, "Attendee name", 120),
        position: optionalText(attendee.position, "Attendee position", 200),
        office: optionalText(attendee.office, "Attendee office", 200),
        unit: requiredNtaText(attendee.unit, "Attendee unit", 200),
        userId: optionalText(attendee.userId, "Attendee user ID", 128),
        manual: attendee.manual === true,
      };
    });
    return {
      number: optionalText(batch.number, "Schedule number", 20) || String(index + 1),
      dateFrom: requiredNtaText(batch.dateFrom, "Start date", 40),
      dateTo: requiredNtaText(batch.dateTo, "End date", 40),
      timeFrom: requiredNtaText(batch.timeFrom, "Start time", 20),
      timeTo: requiredNtaText(batch.timeTo, "End time", 20),
      venueType: batch.venueType,
      venue: requiredNtaText(batch.venue, "Venue", 500),
      link: optionalText(batch.link, "Meeting link", 2048),
      attendees,
    };
  });
}

async function createFodNta(db, uid, requestData) {
  const owner = await db.get(`users/${uid}`);
  if (!owner) throw new WishlistError("failed-precondition", "Your user profile could not be found.", 412);
  const ownerRole = typeof owner.accountRole === "string" ? owner.accountRole.toLowerCase() : "";
  const ownerScope = ntaOwnerScope(owner);
  if (!(["regular", "user"].includes(ownerRole)
      && [undefined, null, "Approved"].includes(owner.accountStatus)
      && ownerScope)) {
    throw new WishlistError("permission-denied", "Only an approved FOD AGRISTAT, DRRM, or AMIA regular account can create this NTA.", 403);
  }

  const ntaId = requestData.ntaId;
  if (typeof ntaId !== "string" || !/^[A-Za-z0-9_-]{20}$/.test(ntaId)) {
    throw new WishlistError("invalid-argument", "A valid Notice to Attend ID is required.", 400);
  }
  const input = requestData.record;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new WishlistError("invalid-argument", "Notice details are required.", 400);
  }
  const mode = input.mode;
  if (!["individual", "batch", "multiple"].includes(mode)) {
    throw new WishlistError("invalid-argument", "Select a valid notice type.", 400);
  }
  const subject = requiredNtaText(input.subject, "Subject", 500);
  const activityTitle = requiredNtaText(input.activityTitle, "Activity title", 500);
  const organizer = requiredNtaText(input.organizer, "Organizer or host", 300);
  const attachmentLink = optionalText(input.attachmentLink, "Attachment Link", 2048);
  let attachmentUrl;
  try { if (attachmentLink) attachmentUrl = new URL(attachmentLink); } catch {}
  if (attachmentLink && (!attachmentUrl || !["http:", "https:"].includes(attachmentUrl.protocol) || !attachmentUrl.hostname)) {
    throw new WishlistError("invalid-argument", "Attachment Link must be a valid HTTP or HTTPS URL.", 400);
  }

  const signatoryAdminId = requiredNtaText(input.signatoryAdminId, "Signatory account", 128);
  const signatory = await db.get(`users/${signatoryAdminId}`);
  const signatoryDesignation = signatory ? ntaAccountDesignation(signatory.designation) : "";
  if (!signatory
      || typeof signatory.accountRole !== "string"
      || signatory.accountRole.toLowerCase() !== "admin"
      || ![undefined, null, "Approved"].includes(signatory.accountStatus)
      || !signatoryDesignation
      || typeof signatory.name !== "string"
      || !signatory.name.trim()
      || signatory.name.trim().length > 120) {
    throw new WishlistError("failed-precondition", "The selected signatory must be an approved Admin with a Chief or OIC designation.", 412);
  }
  const signatoryUnit = [signatory.unit, signatory.assignment, signatory.division, signatory.office]
    .find((value) => typeof value === "string" && value.trim())?.trim() ?? "";
  const signatoryPosition = `${signatoryDesignation}${signatoryUnit ? `, ${signatoryUnit}` : ""}`;

  const routeAccounts = (await db.queryUsersByDivision())
    .sort((first, second) => first.id.localeCompare(second.id));
  const projectLeader = routeAccounts.find((account) => ntaApproverProfile(account, "AGRISTAT/DRRM/AMIA Project Leader"));
  const chief = routeAccounts.find((account) => ntaApproverProfile(account, "Chief"));
  if (!projectLeader) throw new WishlistError("failed-precondition", "An approved Field Operations Division Project Leader Admin account is required.", 412);
  if (!chief) throw new WishlistError("failed-precondition", "An approved Field Operations Division Chief Admin account is required.", 412);
  if (projectLeader.id === chief.id || projectLeader.id === uid || chief.id === uid) {
    throw new WishlistError("failed-precondition", "The NTA approval route must use distinct approver accounts.", 412);
  }

  const record = {
    mode,
    subject,
    activityTitle,
    organizer,
    attachmentLink,
    signatoryName: signatory.name.trim(),
    signatoryDesignation: signatoryPosition,
    signatoryAdminId,
    ownerId: uid,
    ownerOffice: ownerScope.office,
    ownerDivision: ownerScope.division,
    ownerUnit: ownerScope.unit,
    approvalWorkflow: "fod",
    approvalStage: "owner-send",
    initialSignerId: projectLeader.id,
    chiefSignerId: chief.id,
    affixInitialSignature: "No",
    createdAt: new Date(),
    recipientIds: [],
  };

  if (mode === "individual") {
    if (input.venueType !== "physical" && input.venueType !== "virtual") {
      throw new WishlistError("invalid-argument", "Select a valid venue type.", 400);
    }
    const toUserId = optionalText(input.toUserId, "Personnel user ID", 128);
    Object.assign(record, {
      to: requiredNtaText(input.to, "Personnel name", 120),
      toUserId,
      positionDesignation: requiredNtaText(input.positionDesignation, "Personnel position", 200),
      dateFrom: requiredNtaText(input.dateFrom, "Start date", 40),
      dateTo: requiredNtaText(input.dateTo, "End date", 40),
      timeFrom: requiredNtaText(input.timeFrom, "Start time", 20),
      timeTo: requiredNtaText(input.timeTo, "End time", 20),
      venueType: input.venueType,
      venue: requiredNtaText(input.venue, "Venue", 500),
      link: optionalText(input.link, "Meeting link", 2048),
    });
    if (toUserId && toUserId !== uid) record.recipientIds = [toUserId];
  } else {
    const batches = normalizeNtaBatches(input.batches);
    record.batches = batches;
    record.recipientIds = [...new Set(batches.flatMap((batch) => batch.attendees.map((attendee) => attendee.userId)).filter((userId) => userId && userId !== uid))];
  }

  await db.request(":commit", {
    writes: [writeDocument(db, `ntaRecords/${ntaId}`, record, false)],
  });
  return {
    ntaId,
    initialSignerId: projectLeader.id,
    chiefSignerId: chief.id,
    signatoryName: signatory.name.trim(),
    signatoryDesignation: signatoryPosition,
    ownerOffice: ownerScope.office,
    ownerDivision: ownerScope.division,
    ownerUnit: ownerScope.unit,
    recipientIds: record.recipientIds,
  };
}

function normalizeWishlistItems(items) {
  if (items === undefined) return undefined;
  if (!Array.isArray(items) || items.length < 1 || items.length > 20) {
    throw new WishlistError("invalid-argument", "Add between 1 and 20 wishlist items.", 400);
  }
  return items.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new WishlistError("invalid-argument", "A wishlist item is invalid.", 400);
    }
    const desiredGift = requiredText(item.desiredGift, "Desired Gift", 160);
    const description = requiredText(item.description, "Description", 1000);
    const amount = optionalText(item.amount, "Amount", 80);
    const link = optionalText(item.link, "Link", 2048);
    if (link) {
      let url;
      try { url = new URL(link); } catch {}
      if (!url || !["http:", "https:"].includes(url.protocol) || !url.hostname) {
        throw new WishlistError("invalid-argument", "Link must be a valid HTTP or HTTPS URL.", 400);
      }
    }
    return { desiredGift, description, amount, link };
  });
}

function wishlistEntryIsComplete(entry) {
  return typeof entry?.nickname === "string"
    && entry.nickname.trim().length > 0
    && ((Array.isArray(entry.wishlist) && entry.wishlist.length > 0)
      || (entry.hasWishlist === true && typeof entry.itemCount === "number" && entry.itemCount > 0));
}

function wishlistProgress(participantIds, entries) {
  const completedCount = participantIds.filter((userId) => wishlistEntryIsComplete(entries.get(userId))).length;
  return {
    participantCount: participantIds.length,
    completedCount,
    ready: completedCount >= 2,
  };
}

function publicWishlistStatus({ participantCount, completedCount, drawActive, drawParticipantCount = completedCount, revealedCount = 0 }) {
  const drawPoolCount = drawActive ? drawParticipantCount : participantCount;
  return {
    participantCount,
    completedCount,
    ready: drawActive || completedCount >= 2,
    drawActive,
    revealedCount,
    remainingCount: Math.max(0, drawPoolCount - revealedCount),
    updatedAt: new Date(),
  };
}

function createElfsterAssignments(participantIds) {
  if (participantIds.length < 2) {
    throw new WishlistError("failed-precondition", "At least two users must enter a wishlist before the reveal can begin.", 412);
  }
  const cycle = [...participantIds];
  for (let index = cycle.length - 1; index > 0; index -= 1) {
    const otherIndex = randomInt(index);
    [cycle[index], cycle[otherIndex]] = [cycle[otherIndex], cycle[index]];
  }
  return new Map(cycle.map((userId, index) => [userId, cycle[(index + 1) % cycle.length]]));
}

function createElfsterAssignmentsPreserving(participantIds, fixedAssignments) {
  if (participantIds.length < 2) {
    throw new WishlistError("failed-precondition", "At least two users must enter a wishlist before the reveal can begin.", 412);
  }
  const participants = new Set(participantIds);
  const following = new Map();
  const previous = new Map();
  for (const [userId, targetId] of fixedAssignments) {
    if (!participants.has(userId) || !participants.has(targetId) || userId === targetId
      || following.has(userId) || previous.has(targetId)) {
      throw new WishlistError("failed-precondition", "The active draw has conflicting revealed matches and cannot be expanded safely.", 412);
    }
    following.set(userId, targetId);
    previous.set(targetId, userId);
  }

  const paths = [];
  const visited = new Set();
  for (const userId of participantIds) {
    if (previous.has(userId) || visited.has(userId)) continue;
    const path = [];
    let current = userId;
    while (current && !visited.has(current)) {
      path.push(current);
      visited.add(current);
      current = following.get(current);
    }
    if (current) {
      throw new WishlistError("failed-precondition", "The active draw has conflicting revealed matches and cannot be expanded safely.", 412);
    }
    paths.push(path);
  }
  if (visited.size !== participants.size) {
    throw new WishlistError("failed-precondition", "The active draw has conflicting revealed matches and cannot be expanded safely.", 412);
  }
  for (let index = paths.length - 1; index > 0; index -= 1) {
    const otherIndex = randomInt(index + 1);
    [paths[index], paths[otherIndex]] = [paths[otherIndex], paths[index]];
  }

  const assignments = new Map();
  paths.forEach((path, index) => {
    for (let item = 0; item < path.length - 1; item += 1) assignments.set(path[item], path[item + 1]);
    assignments.set(path[path.length - 1], paths[(index + 1) % paths.length][0]);
  });
  return assignments;
}

function randomInt(maxExclusive) {
  const range = 0x100000000;
  const limit = range - (range % maxExclusive);
  const value = new Uint32Array(1);
  do { crypto.getRandomValues(value); } while (value[0] >= limit);
  return value[0] % maxExclusive;
}

function revealedWishlist(assignment, snapshot) {
  return {
    nickname: snapshot.nickname,
    wishlist: snapshot.wishlist,
    cycleId: assignment.cycleId,
  };
}

async function getMyWishlistState(db, uid) {
  return runTransaction(db, async (transaction) => {
    const [participantIds, ownDocuments] = await Promise.all([
      getWishlistParticipants(db, transaction),
      db.batchGet([`myWishlistEntries/${uid}`, "myWishlistDraws/current"], transaction),
    ]);
    const ownEntry = ownDocuments.get(`myWishlistEntries/${uid}`);
    const draw = ownDocuments.get("myWishlistDraws/current");
    const entryDocuments = await db.batchGet(participantIds.map((userId) => `myWishlistEntries/${userId}`), transaction);
    const entries = new Map([...entryDocuments].map(([path, entry]) => [path.split("/").at(-1), entry]));
    const progress = wishlistProgress(participantIds, entries);
    const state = {
      nickname: ownEntry?.nickname ?? "",
      wishlist: ownEntry?.wishlist ?? [],
      participantCount: progress.participantCount,
      completedCount: progress.completedCount,
      ready: progress.ready,
      drawActive: Boolean(draw),
      isParticipant: participantIds.includes(uid),
      revealed: null,
    };

    if (draw) {
      const drawParticipantIds = Array.isArray(draw.participantIds) ? draw.participantIds : [];
      state.participantCount = draw.specifiedUserCount ?? progress.participantCount;
      state.ready = true;
      state.isParticipant = drawParticipantIds.includes(uid);
      if (state.isParticipant) {
        const assignment = await db.get(`myWishlistDraws/current/assignments/${uid}`, transaction);
        if (assignment?.revealed && typeof assignment.targetId === "string") {
          const snapshot = await db.get(`myWishlistDraws/current/snapshots/${assignment.targetId}`, transaction);
          if (snapshot) state.revealed = revealedWishlist(assignment, snapshot);
        }
      }
      return {
        result: state,
        writes: [writeDocument(db, "myWishlistStatus/current", publicWishlistStatus({
          participantCount: state.participantCount,
          completedCount: progress.completedCount,
          drawActive: true,
          drawParticipantCount: drawParticipantIds.length,
          revealedCount: draw.revealedCount ?? 0,
        }))],
      };
    }

    return {
      result: { ...state, ...progress },
      writes: [writeDocument(db, "myWishlistStatus/current", publicWishlistStatus({ ...progress, drawActive: false }))],
    };
  });
}

async function saveMyWishlist(db, uid, requestData) {
  const nickname = requiredText(requestData.nickname, "Nickname", 40);
  const submittedItems = normalizeWishlistItems(requestData.wishlist);
  return runTransaction(db, async (transaction) => {
    const initialDocs = await db.batchGet([
      `users/${uid}`,
      "myWishlistDraws/current",
      `myWishlistEntries/${uid}`,
    ], transaction);
    const profile = initialDocs.get(`users/${uid}`);
    const draw = initialDocs.get("myWishlistDraws/current");
    const previousEntry = initialDocs.get(`myWishlistEntries/${uid}`);
    if (!isWishlistProfile(profile)) {
      throw new WishlistError("permission-denied", "Your account no longer meets the myWishlist access requirements.", 403);
    }
    const participantIds = await getWishlistParticipants(db, transaction);
    if (!participantIds.includes(uid)) {
      throw new WishlistError("permission-denied", "Your account is not an active myWishlist participant.", 403);
    }
    const drawParticipantIds = Array.isArray(draw?.participantIds) ? draw.participantIds : [];
    if (drawParticipantIds.includes(uid)) {
      throw new WishlistError("failed-precondition", "The Elfster reveal has started, so wishlists in the current draw are locked.", 412);
    }
    const otherIds = participantIds.filter((userId) => userId !== uid);
    const otherDocuments = await db.batchGet(otherIds.map((userId) => `myWishlistParticipants/${userId}`), transaction);
    const otherParticipants = new Map(otherIds.map((userId) => [userId, otherDocuments.get(`myWishlistParticipants/${userId}`)]));
    const nicknameKey = nickname.toLocaleLowerCase();
    const duplicateNickname = [...otherParticipants.values()].some((participant) => participant
      && typeof participant.nickname === "string"
      && participant.nickname.trim().toLocaleLowerCase() === nicknameKey);
    if (duplicateNickname) {
      throw new WishlistError("already-exists", "That nickname is already in use. Choose a different nickname.", 409);
    }

    const wishlist = submittedItems ?? previousEntry?.wishlist ?? [];
    const entry = { nickname, wishlist, updatedAt: new Date() };
    const participant = {
      nickname,
      hasWishlist: wishlist.length > 0,
      itemCount: wishlist.length,
      updatedAt: new Date(),
    };
    const writes = [
      writeDocument(db, `myWishlistEntries/${uid}`, entry),
      writeDocument(db, `myWishlistParticipants/${uid}`, participant),
    ];
    const otherEntryDocuments = await db.batchGet(otherIds.map((userId) => `myWishlistEntries/${userId}`), transaction);
    const progressEntries = new Map([[uid, entry], ...[...otherEntryDocuments].map(([path, savedEntry]) => [path.split("/").at(-1), savedEntry])]);
    const progress = wishlistProgress(participantIds, progressEntries);
    if (draw) {
      const existingDrawIds = [...new Set(Array.isArray(draw.participantIds) ? draw.participantIds : [])];
      const existingDrawIdSet = new Set(existingDrawIds);
      const completedIds = participantIds.filter((userId) => wishlistEntryIsComplete(progressEntries.get(userId)));
      const activeDrawIds = [...new Set([...existingDrawIds, ...completedIds])].sort((first, second) => first.localeCompare(second));
      const addedIds = activeDrawIds.filter((userId) => !existingDrawIdSet.has(userId));
      let revealedCount = draw.revealedCount ?? 0;

      if (addedIds.length) {
        if (activeDrawIds.length > 200) {
          throw new WishlistError("resource-exhausted", "This Elfster draw has more than 200 participants. Contact the system administrator.", 429);
        }
        const assignmentDocuments = await db.batchGet(existingDrawIds.map((userId) => `myWishlistDraws/current/assignments/${userId}`), transaction);
        const existingAssignments = new Map([...assignmentDocuments].map(([path, assignment]) => [path.split("/").at(-1), assignment]));
        const fixedAssignments = new Map();
        for (const [userId, assignment] of existingAssignments) {
          if (assignment?.revealed === true) {
            if (typeof assignment.targetId !== "string") {
              throw new WishlistError("failed-precondition", "A revealed Elfster match is missing its assignment and the active draw cannot be expanded safely.", 412);
            }
            fixedAssignments.set(userId, assignment.targetId);
          }
        }
        if (fixedAssignments.size !== (draw.revealedCount ?? 0)) {
          throw new WishlistError("failed-precondition", "The active draw reveal count is inconsistent and cannot be expanded safely.", 412);
        }
        const assignments = createElfsterAssignmentsPreserving(activeDrawIds, fixedAssignments);
        revealedCount = fixedAssignments.size;
        for (const userId of existingDrawIds) {
          if (fixedAssignments.has(userId)) continue;
          const assignmentPath = `myWishlistDraws/current/assignments/${userId}`;
          const assignment = { targetId: assignments.get(userId), cycleId: "current", revealed: false, revealedAt: null };
          writes.push(existingAssignments.has(userId)
            ? patchDocument(db, assignmentPath, { targetId: assignment.targetId }, ["targetId"])
            : writeDocument(db, assignmentPath, assignment, false));
        }
        for (const userId of addedIds) {
          const savedEntry = progressEntries.get(userId);
          writes.push(writeDocument(db, `myWishlistDraws/current/assignments/${userId}`, {
            targetId: assignments.get(userId), cycleId: "current", revealed: false, revealedAt: null,
          }));
          writes.push(writeDocument(db, `myWishlistDraws/current/snapshots/${userId}`, {
            nickname: savedEntry.nickname,
            wishlist: savedEntry.wishlist,
          }));
        }
      }

      const specifiedUserCount = draw.specifiedUserCount ?? progress.participantCount;
      writes.push(patchDocument(db, "myWishlistDraws/current", {
        participantIds: activeDrawIds,
        specifiedUserCount,
        entryCount: activeDrawIds.length,
        revealedCount,
        remainingCount: Math.max(0, activeDrawIds.length - revealedCount),
      }, ["participantIds", "specifiedUserCount", "entryCount", "revealedCount", "remainingCount", "id"]));
      writes.push(writeDocument(db, "myWishlistStatus/current", publicWishlistStatus({
        participantCount: specifiedUserCount,
        completedCount: progress.completedCount,
        drawActive: true,
        drawParticipantCount: activeDrawIds.length,
        revealedCount,
      })));
    } else {
      writes.push(writeDocument(db, "myWishlistStatus/current", publicWishlistStatus({ ...progress, drawActive: false })));
    }
    return {
      result: { saved: true },
      writes,
    };
  });
}

async function revealElfster(db, uid) {
  return runTransaction(db, async (transaction) => {
    const draw = await db.get("myWishlistDraws/current", transaction);
    if (draw) {
      const participantIds = Array.isArray(draw.participantIds) ? draw.participantIds : [];
      if (!participantIds.includes(uid)) {
        throw new WishlistError("failed-precondition", "Your account joined after this Elfster draw started and is not part of the current draw.", 412);
      }
      const assignment = await db.get(`myWishlistDraws/current/assignments/${uid}`, transaction);
      if (!assignment || typeof assignment.targetId !== "string") {
        throw new WishlistError("failed-precondition", "Your Elfster assignment could not be found.", 412);
      }
      const snapshot = await db.get(`myWishlistDraws/current/snapshots/${assignment.targetId}`, transaction);
      if (!snapshot) throw new WishlistError("internal", "The revealed wishlist could not be found.");

      if (assignment.revealed) {
        return { result: { ...revealedWishlist(assignment, snapshot), alreadyRevealed: true }, writes: [] };
      }
      const revealedCount = (draw.revealedCount ?? 0) + 1;
      const changedAssignment = { targetId: assignment.targetId, cycleId: assignment.cycleId ?? "current", revealed: true, revealedAt: new Date() };
      const changedDraw = { revealedCount, remainingCount: Math.max(0, participantIds.length - revealedCount) };
      const eligibleIds = await getWishlistParticipants(db, transaction);
      const entryDocuments = await db.batchGet(eligibleIds.map((userId) => `myWishlistEntries/${userId}`), transaction);
      const entries = new Map([...entryDocuments].map(([path, entry]) => [path.split("/").at(-1), entry]));
      const progress = wishlistProgress(eligibleIds, entries);
      const status = publicWishlistStatus({
        participantCount: draw.specifiedUserCount ?? progress.participantCount,
        completedCount: progress.completedCount,
        drawActive: true,
        drawParticipantCount: participantIds.length,
        revealedCount,
      });
      return {
        result: { ...revealedWishlist(assignment, snapshot), alreadyRevealed: false },
        writes: [
          writeDocument(db, `myWishlistDraws/current/assignments/${uid}`, changedAssignment, true),
          patchDocument(db, "myWishlistDraws/current", changedDraw, ["revealedCount", "remainingCount"]),
          writeDocument(db, "myWishlistStatus/current", status),
        ],
      };
    }

    const participantIds = await getWishlistParticipants(db, transaction);
    if (!participantIds.includes(uid)) {
      throw new WishlistError("permission-denied", "Your account is not an active myWishlist participant.", 403);
    }
    if (participantIds.length > 200) {
      throw new WishlistError("resource-exhausted", "This Elfster draw has more than 200 participants. Contact the system administrator.", 429);
    }

    const entryDocuments = await db.batchGet(participantIds.map((userId) => `myWishlistEntries/${userId}`), transaction);
    const entries = new Map([...entryDocuments].map(([path, entry]) => [path.split("/").at(-1), entry]));
    const progress = wishlistProgress(participantIds, entries);
    if (!progress.ready) {
      throw new WishlistError("failed-precondition", `At least two specified users must save a nickname and wishlist before the reveal can begin (${progress.completedCount} complete).`, 412);
    }
    const drawParticipantIds = participantIds.filter((userId) => wishlistEntryIsComplete(entries.get(userId)));
    if (!drawParticipantIds.includes(uid)) {
      throw new WishlistError("failed-precondition", "Save your nickname and at least one wishlist item before revealing a match.", 412);
    }

    const assignments = createElfsterAssignments(drawParticipantIds);
    const cycleId = "current";
    const now = new Date();
    const myTargetId = assignments.get(uid);
    const myAssignment = { targetId: myTargetId, cycleId, revealed: true, revealedAt: now };
    const targetEntry = entries.get(myTargetId);
    const writes = [writeDocument(db, "myWishlistDraws/current", {
      cycleId,
      participantIds: drawParticipantIds,
      specifiedUserCount: participantIds.length,
      entryCount: drawParticipantIds.length,
      revealedCount: 1,
      remainingCount: drawParticipantIds.length - 1,
      startedAt: now,
    }, false)];
    for (const userId of drawParticipantIds) {
      const targetId = assignments.get(userId);
      writes.push(writeDocument(db, `myWishlistDraws/current/assignments/${userId}`, userId === uid
        ? myAssignment
        : { targetId, cycleId, revealed: false, revealedAt: null }, false));
      const entry = entries.get(userId);
      writes.push(writeDocument(db, `myWishlistDraws/current/snapshots/${userId}`, {
        nickname: entry.nickname,
        wishlist: entry.wishlist,
      }, false));
    }
    writes.push(writeDocument(db, "myWishlistStatus/current", publicWishlistStatus({
      participantCount: participantIds.length,
      completedCount: drawParticipantIds.length,
      drawActive: true,
      revealedCount: 1,
    })));
    return {
      result: {
        nickname: targetEntry.nickname,
        wishlist: targetEntry.wishlist,
        cycleId,
        alreadyRevealed: false,
      },
      writes,
    };
  });
}

const tampohayRootSuperAdminEmail = "rjamescute2@gmail.com";

function tampohayFail(code, message) {
  const httpStatus = code === "unauthenticated" ? 401
    : code === "permission-denied" ? 403
      : code === "invalid-argument" ? 400
        : code === "not-found" ? 404
          : code === "failed-precondition" ? 412 : 500;
  throw new WishlistError(code, message, httpStatus);
}

function currentTampohayYear() {
  return Number(new Intl.DateTimeFormat("en", { timeZone: "Asia/Manila", year: "numeric" }).format(new Date()));
}

function normalizeTampohayYear(value, allowPast = false) {
  const year = Number(value);
  const currentYear = currentTampohayYear();
  if (!Number.isInteger(year) || year < currentYear - (allowPast ? 10 : 0) || year > currentYear + 1) {
    tampohayFail("invalid-argument", "Choose the current Tampohay year or the next year.");
  }
  return year;
}

function tampohayDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const part = (type) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function addTampohayMonths(value, months) {
  const [year, month, day] = value.split("-").map(Number);
  const targetMonth = month - 1 + months;
  const targetYear = year + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  return `${targetYear}-${String(normalizedMonth + 1).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
}

function maxTampohayLoanTermForYear(year, startDate = tampohayDateKey()) {
  const latestDueDate = `${year}-11-30`;
  const firstDueDate = addTampohayMonths(startDate, 1);
  let maxTerm = 0;
  for (let term = 1; term <= 6; term += 1) {
    if (addTampohayMonths(firstDueDate, term - 1) > latestDueDate) break;
    maxTerm = term;
  }
  return maxTerm;
}

function addTampohayDays(value, days) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function tampohayMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function tampohayRegistrationId(year, uid) {
  return `${year}_${uid}`;
}

function tampohayContributionId(year, uid, month, period) {
  return `${year}_${uid}_${String(month).padStart(2, "0")}_${period}`;
}

function tampohayPayrollDateId(year, month, period) {
  return `${year}_${String(month).padStart(2, "0")}_${period}`;
}

function tampohayTimestampDateKey(value) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  if (date && !Number.isNaN(date.getTime())) return tampohayDateKey(date);
  return "";
}

function lateTampohayContributionPenalty(contributionRows, payrollRows, activeUserIds, today = tampohayDateKey()) {
  const schedules = new Map(payrollRows.map((schedule) => [`${schedule.month}_${schedule.period}`, schedule]));
  return tampohayMoney(contributionRows.reduce((total, contribution) => {
    if (!activeUserIds.has(contribution.userId)) return total;
    const schedule = schedules.get(`${contribution.month}_${contribution.period}`);
    if (!schedule?.payrollDate) return total;
    const penaltyStarts = addTampohayDays(schedule.payrollDate, 3);
    if (contribution.paid) {
      const paidDate = tampohayTimestampDateKey(contribution.paidAt);
      return total + (paidDate && paidDate >= penaltyStarts ? 30 : 0);
    }
    return total + (today >= penaltyStarts ? 30 : 0);
  }, 0));
}

function tampohayProfileName(profile, authName) {
  const direct = [profile.name, profile.fullName, authName].find((value) => typeof value === "string" && value.trim());
  if (direct) return direct.trim().slice(0, 120);
  const parts = [profile.firstName, profile.middleName, profile.lastName, profile.suffix]
    .filter((value) => typeof value === "string" && value.trim());
  return parts.join(" ").trim().slice(0, 120) || "My Desk user";
}

async function requireTampohayUser(db, request, projectId, superAdmin = false) {
  const identity = await verifyFirebaseIdToken(request, projectId);
  const profile = await db.get(`users/${identity.uid}`);
  if (!profile || ![undefined, null, "Approved"].includes(profile.accountStatus)) {
    tampohayFail("permission-denied", "Only approved My Desk accounts can use myTampohay.");
  }
  if (superAdmin && identity.email.toLowerCase() !== tampohayRootSuperAdminEmail && profile.accountRole !== "superadmin") {
    tampohayFail("permission-denied", "Only the Super Admin can manage myTampohay records.");
  }
  return { ...identity, profile };
}

async function registerTampohay(db, identity, data) {
  const year = normalizeTampohayYear(data.year);
  const shares = Number(data.shares);
  if (!Number.isInteger(shares) || shares < 1 || shares > 5) {
    tampohayFail("invalid-argument", "Choose between 1 and 5 shares.");
  }
  const path = `tampohayRegistrations/${tampohayRegistrationId(year, identity.uid)}`;
  const now = new Date();
  await runTransaction(db, async (transaction) => {
    if (await db.get(path, transaction)) tampohayFail("failed-precondition", "A registration already exists for this year.");
    const profile = identity.profile;
    const unit = String(profile.unit ?? profile.assignment ?? "").trim().slice(0, 120) || "Not specified";
    return {
      result: true,
      writes: [writeDocument(db, path, {
        userId: identity.uid,
        year,
        name: tampohayProfileName(profile, identity.name),
        unit,
        shares,
        contributionPerShare: 500,
        registrationFeeAmount: 20,
        status: "Pending",
        createdAt: now,
        updatedAt: now,
        approvedAt: null,
      }, false)],
    };
  });
  return { registered: true, status: "Pending" };
}

async function setTampohayRegistrationStatus(db, identity, data) {
  const year = normalizeTampohayYear(data.year, true);
  const uid = typeof data.userId === "string" ? data.userId : "";
  const status = data.status;
  if (!uid || !["Approved", "Pending", "Deleted"].includes(status)) {
    tampohayFail("invalid-argument", "The registration update is invalid.");
  }
  const path = `tampohayRegistrations/${tampohayRegistrationId(year, uid)}`;
  await runTransaction(db, async (transaction) => {
    const record = await db.get(path, transaction);
    if (!record) tampohayFail("not-found", "The Tampohay registration was not found.");
    const now = new Date();
    let approvedAt = null;
    if (status === "Approved") {
      const previous = record.approvedAt ? new Date(record.approvedAt) : null;
      approvedAt = record.status === "Approved" && previous && !Number.isNaN(previous.getTime()) ? previous : now;
    }
    const writes = [patchDocument(db, path, { status, approvedAt, updatedAt: now }, ["status", "approvedAt", "updatedAt"])];
    if (status === "Approved") {
      const paths = Array.from({ length: 24 }, (_, index) => `tampohayContributions/${tampohayContributionId(year, uid, Math.floor(index / 2) + 1, (index % 2) + 1)}`);
      const existing = await db.batchGet(paths, transaction);
      paths.forEach((contributionPath, index) => {
        if (existing.get(contributionPath)) return;
        const month = Math.floor(index / 2) + 1;
        const period = (index % 2) + 1;
        writes.push(writeDocument(db, contributionPath, {
          userId: uid, year, month, period,
          amount: Number(record.shares) * 500,
          paid: false, paidAt: null, paidBy: null, createdAt: now,
        }, false));
      });
    }
    return { result: true, writes };
  });
  return { updated: true, status };
}

async function setTampohayContributionPaid(db, identity, data) {
  const year = normalizeTampohayYear(data.year, true);
  const uid = typeof data.userId === "string" ? data.userId : "";
  const month = Number(data.month);
  const period = Number(data.period);
  if (!uid || !Number.isInteger(month) || month < 1 || month > 12 || ![1, 2].includes(period) || typeof data.paid !== "boolean") {
    tampohayFail("invalid-argument", "The contribution update is invalid.");
  }
  const path = `tampohayContributions/${tampohayContributionId(year, uid, month, period)}`;
  if (!await db.get(path)) tampohayFail("not-found", "The contribution period was not found.");
  const paidAt = data.paid ? new Date() : null;
  await db.request(":commit", { writes: [patchDocument(db, path, { paid: data.paid, paidAt, paidBy: data.paid ? identity.uid : null }, ["paid", "paidAt", "paidBy"])] });
  return { updated: true, paid: data.paid };
}

async function getTampohayPayrollDates(db, data) {
  const year = normalizeTampohayYear(data.year, true);
  const schedules = await db.queryCollection("tampohayPayrollDates", [{ field: "year", value: year }]);
  return schedules.sort((left, right) => left.month - right.month || left.period - right.period);
}

async function setTampohayPayrollDate(db, identity, data) {
  const year = normalizeTampohayYear(data.year, true);
  const month = Number(data.month);
  const period = Number(data.period);
  const payrollDate = typeof data.payrollDate === "string" ? data.payrollDate : "";
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(payrollDate);
  if (!Number.isInteger(month) || month < 1 || month > 12 || ![1, 2].includes(period)
    || !dateMatch
    || new Date(`${payrollDate}T00:00:00.000Z`).toISOString().slice(0, 10) !== payrollDate) {
    tampohayFail("invalid-argument", "Choose a valid payroll date for the selected quincena.");
  }
  const record = {
    year,
    month,
    period,
    payrollDate,
    updatedAt: new Date(),
    updatedBy: identity.uid,
  };
  const path = `tampohayPayrollDates/${tampohayPayrollDateId(year, month, period)}`;
  await db.request(":commit", { writes: [writeDocument(db, path, record)] });
  return { updated: true, schedule: { ...record, id: tampohayPayrollDateId(year, month, period) } };
}

async function applyTampohayLoan(db, identity, data) {
  const year = normalizeTampohayYear(data.year);
  const amount = tampohayMoney(Number(data.amount));
  const termMonths = Number(data.termMonths);
  if (!Number.isFinite(amount) || amount < 500 || amount > 100000) {
    tampohayFail("invalid-argument", "Enter a cash loan amount from ₱500 to ₱100,000.");
  }
  const maxAllowedTerm = maxTampohayLoanTermForYear(year);
  if (!Number.isInteger(termMonths) || termMonths < 1 || termMonths > maxAllowedTerm) {
    tampohayFail("invalid-argument", maxAllowedTerm === 0
      ? `No repayment term is available. The final installment must be due by November 30, ${year}.`
      : `Choose a repayment term from 1 to ${maxAllowedTerm} month${maxAllowedTerm === 1 ? "" : "s"} so the final installment is due by November 30, ${year}.`);
  }
  const registration = await db.get(`tampohayRegistrations/${tampohayRegistrationId(year, identity.uid)}`);
  if (!registration || registration.status !== "Approved") {
    tampohayFail("failed-precondition", "Your Tampohay registration must be approved before applying for a loan.");
  }
  const moneyPot = await calculateTampohayMoneyPot(db, year);
  if (!moneyPot.contributionRows.some((contribution) => contribution.userId === identity.uid && contribution.paid)) {
    tampohayFail("failed-precondition", `At least one paid cash contribution for ${year} is required before applying for a loan.`);
  }
  if (amount > moneyPot.availableFunds) {
    tampohayFail("failed-precondition", `Insufficient Money Pot funds. Available for a cash loan: ₱${moneyPot.availableFunds.toFixed(2)}.`);
  }
  const interestAmount = tampohayMoney(amount * 0.05 * termMonths);
  const totalDue = tampohayMoney(amount + interestAmount);
  const monthlyDue = tampohayMoney(totalDue / termMonths);
  const loanId = crypto.randomUUID().replaceAll("-", "").slice(0, 20);
  const now = new Date();
  await db.request(":commit", { writes: [writeDocument(db, `tampohayLoans/${loanId}`, {
    userId: identity.uid, year, name: registration.name, unit: registration.unit,
    amount, termMonths, monthlyInterestRate: 0.05, interestAmount, monthlyDue, totalDue,
    overduePenaltyPerInstallment: 30, status: "Pending", repaymentSchedule: [],
    createdAt: now, updatedAt: now, approvedAt: null, reviewedBy: null,
  }, false)] });
  return { loanId, status: "Pending", interestAmount, totalDue, monthlyDue };
}

function buildTampohayLoanSchedule(approvedAt, termMonths, totalDue) {
  const firstDueDate = addTampohayMonths(tampohayDateKey(approvedAt), 1);
  const totalCents = Math.round(totalDue * 100);
  const baseCents = Math.floor(totalCents / termMonths);
  let allocatedCents = 0;
  return Array.from({ length: termMonths }, (_, index) => {
    const installmentCents = index === termMonths - 1 ? totalCents - allocatedCents : baseCents;
    allocatedCents += installmentCents;
    return { installment: index + 1, dueDate: addTampohayMonths(firstDueDate, index), amount: tampohayMoney(installmentCents / 100), paid: false, paidAt: null };
  });
}

async function reviewTampohayLoan(db, identity, data) {
  const loanId = typeof data.loanId === "string" ? data.loanId : "";
  const status = data.status;
  if (!loanId || !["Approved", "Disapproved"].includes(status)) tampohayFail("invalid-argument", "The loan decision is invalid.");
  const path = `tampohayLoans/${loanId}`;
  await runTransaction(db, async (transaction) => {
    const loan = await db.get(path, transaction);
    if (!loan) tampohayFail("not-found", "The Tampohay loan was not found.");
    if (loan.status !== "Pending") tampohayFail("failed-precondition", "Only pending loans can be reviewed.");
    const approvedAt = new Date();
    if (status === "Approved") {
      const maxAllowedTerm = maxTampohayLoanTermForYear(Number(loan.year), tampohayDateKey(approvedAt));
      if (!Number.isInteger(loan.termMonths) || loan.termMonths < 1 || loan.termMonths > maxAllowedTerm) {
        tampohayFail("failed-precondition", `This loan term would extend beyond November 30, ${loan.year}. Ask the member to reapply with a shorter term.`);
      }
      const moneyPot = await calculateTampohayMoneyPot(db, Number(loan.year), transaction);
      if (!moneyPot.contributionRows.some((contribution) => contribution.userId === loan.userId && contribution.paid)) {
        tampohayFail("failed-precondition", `At least one paid cash contribution for ${loan.year} is required before a loan can be approved.`);
      }
      if (Number(loan.amount) > moneyPot.availableFunds) {
        tampohayFail("failed-precondition", `Insufficient Money Pot funds. Available for a cash loan: ₱${moneyPot.availableFunds.toFixed(2)}.`);
      }
    }
    return { result: true, writes: [patchDocument(db, path, {
      status,
      approvedAt: status === "Approved" ? approvedAt : null,
      repaymentSchedule: status === "Approved" ? buildTampohayLoanSchedule(approvedAt, loan.termMonths, loan.totalDue) : [],
      reviewedBy: identity.uid,
      updatedAt: approvedAt,
    }, ["status", "approvedAt", "repaymentSchedule", "reviewedBy", "updatedAt"]) ] };
  });
  return { updated: true, status };
}

async function setTampohayLoanInstallmentPaid(db, identity, data) {
  const loanId = typeof data.loanId === "string" ? data.loanId : "";
  const installmentNumber = Number(data.installment);
  if (!loanId || !Number.isInteger(installmentNumber) || installmentNumber < 1 || typeof data.paid !== "boolean") {
    tampohayFail("invalid-argument", "The installment update is invalid.");
  }
  const path = `tampohayLoans/${loanId}`;
  await runTransaction(db, async (transaction) => {
    const loan = await db.get(path, transaction);
    if (!loan) tampohayFail("not-found", "The Tampohay loan was not found.");
    if (loan.status !== "Approved") tampohayFail("failed-precondition", "Only approved loans can record installments.");
    const schedule = [...(loan.repaymentSchedule ?? [])];
    const index = schedule.findIndex((item) => item.installment === installmentNumber);
    if (index < 0) tampohayFail("not-found", "The installment was not found.");
    schedule[index] = { ...schedule[index], paid: data.paid, paidAt: data.paid ? new Date() : null, paidBy: data.paid ? identity.uid : null };
    return { result: true, writes: [patchDocument(db, path, { repaymentSchedule: schedule, updatedAt: new Date() }, ["repaymentSchedule", "updatedAt"])] };
  });
  return { updated: true, paid: data.paid };
}

function overdueTampohayInstallments(loan, today = tampohayDateKey()) {
  return (loan.repaymentSchedule ?? []).filter((item) => !item.paid && item.dueDate < today).length;
}

function outstandingTampohayLoanPrincipal(loan) {
  if (loan.status !== "Approved") return 0;
  const amountCents = Math.max(0, Math.round(Number(loan.amount || 0) * 100));
  const termMonths = Math.max(1, Math.trunc(Number(loan.termMonths) || 1));
  const basePrincipalCents = Math.floor(amountCents / termMonths);
  const principalCentsByInstallment = (installment) => installment === termMonths
    ? amountCents - basePrincipalCents * (termMonths - 1)
    : basePrincipalCents;
  const principalPaidCents = (loan.repaymentSchedule ?? [])
    .filter((installment) => installment.paid)
    .reduce((total, installment) => total + principalCentsByInstallment(Number(installment.installment)), 0);
  return tampohayMoney(Math.max(0, amountCents - principalPaidCents) / 100);
}

async function calculateTampohayMoneyPot(db, year, transaction) {
  const [registrationRows, contributionRows, loanRows, payrollRows] = await Promise.all([
    db.queryCollection("tampohayRegistrations", [{ field: "year", value: year }], transaction),
    db.queryCollection("tampohayContributions", [{ field: "year", value: year }], transaction),
    db.queryCollection("tampohayLoans", [{ field: "year", value: year }], transaction),
    db.queryCollection("tampohayPayrollDates", [{ field: "year", value: year }], transaction),
  ]);
  const activeUserIds = new Set(registrationRows.filter((record) => record.status === "Approved").map((record) => record.userId));
  const paidContributionTotal = tampohayMoney(contributionRows.reduce((total, item) => total + (item.paid ? Number(item.amount || 0) : 0), 0));
  const loanInterestTotal = tampohayMoney(loanRows.reduce((total, loan) => total + (loan.status === "Approved" ? Number(loan.interestAmount || 0) : 0), 0));
  const loanPenaltyTotal = tampohayMoney(loanRows.reduce((total, loan) => total + (loan.status === "Approved" ? overdueTampohayInstallments(loan) * 30 : 0), 0));
  const contributionPenaltyTotal = lateTampohayContributionPenalty(contributionRows, payrollRows, activeUserIds);
  const registrationFeeTotal = tampohayMoney(registrationRows.reduce((total, record) => total + (record.status === "Approved" ? Number(record.registrationFeeAmount ?? 20) : 0), 0));
  const totalMoneyCollection = tampohayMoney(paidContributionTotal + loanInterestTotal + loanPenaltyTotal + contributionPenaltyTotal + registrationFeeTotal);
  const outstandingLoanPrincipal = tampohayMoney(loanRows.reduce((total, loan) => total + outstandingTampohayLoanPrincipal(loan), 0));
  return {
    registrationRows,
    contributionRows,
    loanRows,
    payrollRows,
    paidContributionTotal,
    loanInterestTotal,
    loanPenaltyTotal,
    contributionPenaltyTotal,
    registrationFeeTotal,
    totalMoneyCollection,
    outstandingLoanPrincipal,
    availableFunds: totalMoneyCollection,
  };
}

async function getTampohayMoneyPot(db, data) {
  const year = normalizeTampohayYear(data.year, true);
  const totals = await calculateTampohayMoneyPot(db, year);
  return {
    year,
    totalMoneyCollection: totals.totalMoneyCollection,
    outstandingLoanPrincipal: totals.outstandingLoanPrincipal,
    availableFunds: totals.availableFunds,
  };
}

async function calculateTampohayRelease(db, data) {
  const year = normalizeTampohayYear(data.year, true);
  const approvalDeadline = Date.parse(`${year}-01-20T00:00:00+08:00`);
  const totals = await calculateTampohayMoneyPot(db, year);
  const { registrationRows, contributionRows, loanRows } = totals;
  const eligible = registrationRows.filter((record) => record.status === "Approved" && Date.parse(record.approvedAt) < approvalDeadline);
  const eligibleIds = new Set(eligible.map((record) => record.userId));
  const shareTotal = eligible.reduce((total, record) => total + Number(record.shares || 0), 0);
  const paidTotals = new Map();
  for (const contribution of contributionRows) {
    if (contribution.paid && eligibleIds.has(contribution.userId)) {
      paidTotals.set(contribution.userId, (paidTotals.get(contribution.userId) ?? 0) + Number(contribution.amount || 0));
    }
  }
  const interestTotal = totals.loanInterestTotal;
  const penaltyTotal = totals.loanPenaltyTotal;
  const contributionPenaltyTotal = totals.contributionPenaltyTotal;
  const registrationFeeTotal = totals.registrationFeeTotal;
  const releasePool = tampohayMoney(interestTotal + penaltyTotal + contributionPenaltyTotal + registrationFeeTotal);
  const perShareInterest = shareTotal > 0 ? tampohayMoney(releasePool / shareTotal) : 0;
  const rows = eligible.map((record) => {
    const contributionTotal = tampohayMoney(paidTotals.get(record.userId) ?? 0);
    const releaseInterest = tampohayMoney(perShareInterest * Number(record.shares || 0));
    return { userId: record.userId, name: record.name, unit: record.unit, shares: Number(record.shares || 0), contributionTotal, releaseInterest, totalRelease: tampohayMoney(contributionTotal + releaseInterest) };
  });
  const existingRows = await db.queryCollection("tampohayReleases", [{ field: "year", value: year }]);
  const writes = existingRows
    .filter((record) => !eligibleIds.has(record.userId))
    .map((record) => ({ delete: db.documentName(`tampohayReleases/${record.id}`) }));
  const calculatedAt = new Date();
  rows.forEach((record) => writes.push(writeDocument(db, `tampohayReleases/${year}_${record.userId}`, {
    ...record, year, releasePool, perShareInterest, interestTotal, penaltyTotal, contributionPenaltyTotal, registrationFeeTotal, calculatedAt,
  })));
  for (let offset = 0; offset < writes.length; offset += 450) {
    await db.request(":commit", { writes: writes.slice(offset, offset + 450) });
  }
  return { calculated: true, year, shareTotal, releasePool, perShareInterest, interestTotal, penaltyTotal, contributionPenaltyTotal, registrationFeeTotal, eligibleCount: rows.length };
}

async function handleTampohayAction(db, request, projectId, action, data) {
  const adminActions = new Set([
    "setTampohayRegistrationStatus", "setTampohayContributionPaid", "reviewTampohayLoan",
    "setTampohayLoanInstallmentPaid", "setTampohayPayrollDate", "calculateTampohayRelease",
  ]);
  const identity = await requireTampohayUser(db, request, projectId, adminActions.has(action));
  if (action === "registerTampohay") return registerTampohay(db, identity, data);
  if (action === "setTampohayRegistrationStatus") return setTampohayRegistrationStatus(db, identity, data);
  if (action === "setTampohayContributionPaid") return setTampohayContributionPaid(db, identity, data);
  if (action === "getTampohayPayrollDates") return getTampohayPayrollDates(db, data);
  if (action === "setTampohayPayrollDate") return setTampohayPayrollDate(db, identity, data);
  if (action === "getTampohayMoneyPot") return getTampohayMoneyPot(db, data);
  if (action === "applyTampohayLoan") return applyTampohayLoan(db, identity, data);
  if (action === "reviewTampohayLoan") return reviewTampohayLoan(db, identity, data);
  if (action === "setTampohayLoanInstallmentPaid") return setTampohayLoanInstallmentPaid(db, identity, data);
  if (action === "calculateTampohayRelease") return calculateTampohayRelease(db, data);
  tampohayFail("not-found", "The Tampohay service action was not found.");
}

function mapFirestoreError(cause) {
  if (!(cause instanceof FirestoreError)) return cause;
  if (cause.httpStatus === 404) return new WishlistError("not-found", "A wishlist record could not be found.", 404);
  if (cause.status === "ABORTED" || cause.httpStatus === 409) {
    return new WishlistError("aborted", "The wishlist changed while the request was being saved. Please retry.", 409);
  }
  if (cause.httpStatus === 429) return new WishlistError("resource-exhausted", "The wishlist service is busy. Please retry later.", 429);
  console.error("[myWishlist] Firestore request failed", cause.httpStatus, cause.status);
  return new WishlistError("unavailable", "The wishlist database is temporarily unavailable. Contact the administrator.", 503);
}

async function readRequestData(request) {
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > maxRequestBytes) throw new WishlistError("invalid-argument", "The wishlist request is too large.", 413);
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxRequestBytes) {
    throw new WishlistError("invalid-argument", "The wishlist request is too large.", 413);
  }
  try {
    const data = text ? JSON.parse(text) : {};
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid request body");
    return data;
  } catch {
    throw new WishlistError("invalid-argument", "The wishlist request is invalid.", 400);
  }
}

function errorResponse(request, env, cause) {
  const error = mapFirestoreError(cause);
  if (error instanceof WishlistError) {
    return jsonResponse(request, env, { error: { code: error.code, message: error.message } }, error.httpStatus);
  }
  console.error("[myWishlist] Unexpected request failure", error?.name || "Error", error?.message || "Unknown error");
  return jsonResponse(request, env, {
    error: { code: "internal", message: "The myWishlist service could not complete the request. Contact the administrator." },
  }, 500);
}

export default {
  async fetch(request, env) {
    const originError = getRequestOriginError(request, env);
    if (originError) return errorResponse(request, env, originError);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: jsonResponse(request, env, {}).headers });
    if (request.method !== "POST") {
      return errorResponse(request, env, new WishlistError("invalid-argument", "Use POST for myWishlist requests.", 405));
    }

    const action = new URL(request.url).pathname.split("/").filter(Boolean).at(-1);
    const tampohayActions = [
      "registerTampohay", "setTampohayRegistrationStatus", "setTampohayContributionPaid",
      "applyTampohayLoan", "reviewTampohayLoan", "setTampohayLoanInstallmentPaid",
      "getTampohayPayrollDates", "setTampohayPayrollDate", "getTampohayMoneyPot", "calculateTampohayRelease",
    ];
    if (!["getMyWishlistState", "saveMyWishlist", "revealElfster", "createFodNta", ...tampohayActions].includes(action)) {
      return errorResponse(request, env, new WishlistError("not-found", "This service action was not found.", 404));
    }

    try {
      if (request.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
        throw new WishlistError("invalid-argument", "Send a JSON wishlist request.", 400);
      }
      const data = await readRequestData(request);
      const projectId = env.FIREBASE_PROJECT_ID;
      const db = new FirestoreClient(env);
      let result;
      if (tampohayActions.includes(action)) {
        result = await handleTampohayAction(db, request, projectId, action, data);
      } else if (action === "createFodNta") {
        const identity = await verifyFirebaseIdToken(request, projectId);
        result = await createFodNta(db, identity.uid, data);
      } else {
        const { uid } = await requireWishlistUser(db, request, projectId);
        if (action === "getMyWishlistState") result = await getMyWishlistState(db, uid);
        else if (action === "saveMyWishlist") result = await saveMyWishlist(db, uid, data);
        else result = await revealElfster(db, uid);
      }
      return jsonResponse(request, env, { data: result });
    } catch (cause) {
      return errorResponse(request, env, cause);
    }
  },
};
