import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.resolve(__dirname, '../../firebase-applet-config.json');

let cachedConfig = null;
let cachedAdminApp = null;
let cachedDb = null;

/**
 * Load public Firebase Web App config + named Firestore Enterprise database ID.
 */
export async function getFirebaseConfig() {
  if (cachedConfig) return cachedConfig;
  try {
    const raw = await readFile(CONFIG_PATH, 'utf8');
    cachedConfig = JSON.parse(raw);
    return cachedConfig;
  } catch {
    return null;
  }
}

/**
 * Initialize Firebase Admin SDK lazily using Application Default Credentials (Cloud Run / GCP).
 */
export async function getAdminApp() {
  if (cachedAdminApp) return cachedAdminApp;
  const cfg = await getFirebaseConfig();
  if (!cfg?.projectId) return null;

  const existing = getApps();
  cachedAdminApp =
    existing.length > 0
      ? existing[0]
      : initializeApp({
          projectId: cfg.projectId,
        });
  return cachedAdminApp;
}

/**
 * Get the named Firestore Enterprise database (`oakhaven-realms-db`) via Firebase Admin SDK.
 */
export async function getAdminFirestore() {
  if (cachedDb) return cachedDb;
  const cfg = await getFirebaseConfig();
  const app = await getAdminApp();
  if (!app || !cfg?.firestoreDatabaseId) return null;
  cachedDb = getFirestore(app, cfg.firestoreDatabaseId);
  return cachedDb;
}

/**
 * Cryptographically verify a Firebase Auth ID token using Firebase Admin SDK.
 * Never decodes tokens without signature verification.
 */
export async function verifyFirebaseIdToken(idToken) {
  if (typeof idToken !== 'string' || idToken.length < 20) return null;
  const app = await getAdminApp();
  if (!app) return null;
  try {
    const decoded = await getAuth(app).verifyIdToken(idToken);
    return {
      uid: decoded.uid,
      name: decoded.name || null,
      email: decoded.email || null,
      emailVerified: Boolean(decoded.email_verified),
      picture: decoded.picture || null,
    };
  } catch (err) {
    console.warn('[FirebaseAdmin] ID token verification failed:', err.message);
    return null;
  }
}

function parseAllowlist(extra, envValue, lowercase = false) {
  const out = new Set();
  const addItem = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    out.add(lowercase ? clean.toLowerCase() : clean);
  };
  if (extra) {
    for (const entry of extra) addItem(entry);
  }
  if (typeof envValue === 'string' && envValue.trim()) {
    for (const part of envValue.split(',')) addItem(part);
  }
  return out;
}

/**
 * Determine whether a cryptographically verified Firebase user is a server administrator.
 * Checks UID allowlist (`ADMIN_UIDS`) and verified-email allowlist (`ADMIN_EMAILS`).
 */
export function isVerifiedAdmin(verified, adminConfig = {}) {
  if (!verified?.uid) return false;

  const uidAllowlist = parseAllowlist(adminConfig?.adminUids, process.env.ADMIN_UIDS, false);
  if (uidAllowlist.has(verified.uid)) return true;

  if (verified.emailVerified === true && typeof verified.email === 'string' && verified.email) {
    const emailAllowlist = parseAllowlist(
      adminConfig?.adminEmails,
      process.env.ADMIN_EMAILS,
      true
    );
    if (emailAllowlist.has(verified.email.trim().toLowerCase())) return true;
  }

  return false;
}
