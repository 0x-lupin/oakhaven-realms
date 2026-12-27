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
      picture: decoded.picture || null,
    };
  } catch (err) {
    console.warn('[FirebaseAdmin] ID token verification failed:', err.message);
    return null;
  }
}
