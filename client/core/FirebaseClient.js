import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getAuth,
  getFirestore,
  GoogleAuthProvider,
  initializeApp,
  limit,
  onAuthStateChanged,
  onSnapshot,
  query,
  signInWithPopup,
  signOut,
  where,
} from 'firebase-sdk';

export const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write',
});

/**
 * Browser Firebase Authentication (Google Sign-In via signInWithPopup) +
 * Firestore Enterprise Web SDK manager with structured FirestoreErrorInfo handling,
 * auth-gated onSnapshot listeners, 127.0.0.1 redirect guard, and embedded iframe fallback.
 */
export class FirebaseClient {
  constructor({ events }) {
    this.events = events;
    this.app = null;
    this.auth = null;
    this.db = null;
    this.config = null;
    this.user = null;
    this.characterDoc = null;
    this.myNotes = [];
    this.publicNotes = [];
    this.popupBlocked = false;
    this.ready = false;

    this._unsubChar = null;
    this._unsubMyNotes = null;
    this._unsubPublicNotes = null;
    this._unsubAuth = null;
  }

  async init() {
    // Normalize 127.0.0.1 -> localhost for Firebase Auth domain compatibility
    const standaloneUrl = new URL(window.location.href);
    if (standaloneUrl.hostname === '127.0.0.1') {
      standaloneUrl.hostname = 'localhost';
      window.location.replace(standaloneUrl.toString());
      return false;
    }

    try {
      const cfgUrl = new URL('../api/firebase-config', import.meta.url).href;
      const res = await fetch(cfgUrl, { cache: 'no-cache' });
      if (!res.ok) return false;
      this.config = await res.json();
      if (!this.config?.apiKey || !this.config?.projectId) return false;

      this.app = initializeApp(this.config);
      this.auth = getAuth(this.app);
      this.db = this.config.firestoreDatabaseId
        ? getFirestore(this.app, this.config.firestoreDatabaseId)
        : getFirestore(this.app);

      this.ready = true;
      this._bindAuthListener();
      return true;
    } catch (err) {
      console.warn('[FirebaseClient] Init skipped:', err.message);
      return false;
    }
  }

  isEmbeddedFrame() {
    try {
      return window.self !== window.top;
    } catch {
      return true;
    }
  }

  getStandaloneUrl() {
    const u = new URL(window.location.href);
    if (u.hostname === '127.0.0.1') u.hostname = 'localhost';
    return u.toString();
  }

  handleFirestoreError(error, operationType, path) {
    const u = this.auth?.currentUser;
    const errInfo = {
      error: error instanceof Error ? error.message : String(error),
      operationType,
      path,
      authInfo: {
        userId: u?.uid ?? null,
        email: u?.email ?? null,
        emailVerified: u?.emailVerified ?? null,
        isAnonymous: u?.isAnonymous ?? null,
        tenantId: u?.tenantId ?? null,
        providerInfo:
          u?.providerData?.map((p) => ({
            providerId: p.providerId,
            email: p.email,
          })) || [],
      },
    };
    console.error('Firestore Error: ', JSON.stringify(errInfo));
    throw new Error(JSON.stringify(errInfo));
  }

  _clearSubscriptions() {
    this._unsubChar?.();
    this._unsubMyNotes?.();
    this._unsubPublicNotes?.();
    this._unsubChar = null;
    this._unsubMyNotes = null;
    this._unsubPublicNotes = null;
  }

  _bindAuthListener() {
    this._unsubAuth?.();
    this._unsubAuth = onAuthStateChanged(this.auth, async (user) => {
      this._clearSubscriptions();
      this.user = user || null;
      this.characterDoc = null;
      this.myNotes = [];
      this.publicNotes = [];

      if (!user) {
        this.events.emit('auth:changed', { user: null, idToken: null });
        this.events.emit('journal:updated', {
          myNotes: [],
          publicNotes: [],
          characterDoc: null,
        });
        return;
      }

      let idToken = null;
      try {
        idToken = await user.getIdToken();
      } catch (err) {
        console.warn('[FirebaseClient] Failed getting ID token:', err.message);
      }

      this.events.emit('auth:changed', {
        user: {
          uid: user.uid,
          displayName: user.displayName || 'Adventurer',
          email: user.email || '',
          photoURL: user.photoURL || '',
        },
        idToken,
      });

      this._attachFirestoreListeners(user);
    });
  }

  _attachFirestoreListeners(user) {
    if (!this.db || !user) return;

    // 1. Live read-only listener for the player's own server-authoritative character document
    const charPath = `characters/${user.uid}`;
    this._unsubChar = onSnapshot(
      doc(this.db, 'characters', user.uid),
      (snap) => {
        this.characterDoc = snap.exists() ? snap.data() : null;
        this.events.emit('journal:updated', {
          myNotes: this.myNotes,
          publicNotes: this.publicNotes,
          characterDoc: this.characterDoc,
        });
      },
      (err) => {
        try {
          this.handleFirestoreError(err, OperationType.GET, charPath);
        } catch {}
      }
    );

    // 2. Player's personal expedition notes (filtered by ownerId == user.uid to match firestore.rules)
    const myNotesQuery = query(
      collection(this.db, 'adventurerNotes'),
      where('ownerId', '==', user.uid),
      limit(25)
    );
    this._unsubMyNotes = onSnapshot(
      myNotesQuery,
      (snap) => {
        this.myNotes = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        this.events.emit('journal:updated', {
          myNotes: this.myNotes,
          publicNotes: this.publicNotes,
          characterDoc: this.characterDoc,
        });
      },
      (err) => {
        try {
          this.handleFirestoreError(err, OperationType.LIST, 'adventurerNotes');
        } catch {}
      }
    );

    // 3. Public Oakhaven Tavern Board notices (filtered by isPublic == true to match firestore.rules)
    const publicQuery = query(
      collection(this.db, 'adventurerNotes'),
      where('isPublic', '==', true),
      limit(25)
    );
    this._unsubPublicNotes = onSnapshot(
      publicQuery,
      (snap) => {
        this.publicNotes = snap.docs
          .map((d) => ({ id: d.id, ...d.data() }))
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        this.events.emit('journal:updated', {
          myNotes: this.myNotes,
          publicNotes: this.publicNotes,
          characterDoc: this.characterDoc,
        });
      },
      (err) => {
        try {
          this.handleFirestoreError(err, OperationType.LIST, 'adventurerNotes');
        } catch {}
      }
    );
  }

  async signInWithGoogle() {
    if (!this.auth) {
      return { ok: false, error: 'Sign-in is not available right now.' };
    }

    const standaloneUrl = new URL(window.location.href);
    if (standaloneUrl.hostname === '127.0.0.1') {
      standaloneUrl.hostname = 'localhost';
      window.location.replace(standaloneUrl.toString());
      return { ok: false, redirecting: true };
    }

    try {
      const provider = new GoogleAuthProvider();
      const result = await signInWithPopup(this.auth, provider);
      this.popupBlocked = false;
      const idToken = await result.user.getIdToken();
      return { ok: true, user: result.user, idToken };
    } catch (err) {
      const code = err?.code || '';
      const popupIssue =
        this.isEmbeddedFrame() ||
        code === 'auth/popup-blocked' ||
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/cancelled-popup-request' ||
        code === 'auth/unauthorized-domain';
      if (popupIssue) {
        this.popupBlocked = true;
        this.events.emit('auth:popup_fallback', {
          url: this.getStandaloneUrl(),
          code,
        });
      }
      return { ok: false, code, error: err?.message || 'Google Sign-In failed.' };
    }
  }

  async signOutUser() {
    if (!this.auth) return;
    await signOut(this.auth);
  }

  async getIdToken() {
    if (!this.auth?.currentUser) return null;
    try {
      return await this.auth.currentUser.getIdToken();
    } catch {
      return null;
    }
  }

  /**
   * Deferred Sign-In on Save: prompts Google Sign-In if unauthenticated, then writes
   * an expedition journal entry or public Tavern Board notice to Firestore.
   */
  async createAdventurerNote({ title, body, zoneId, isPublic, authorName }) {
    if (!this.auth || !this.db) {
      throw new Error('Journal service is initializing.');
    }

    if (!this.auth.currentUser) {
      const signInRes = await this.signInWithGoogle();
      if (!signInRes.ok) {
        throw new Error(signInRes.error || 'Sign in with Google to save journal notes.');
      }
    }

    const user = this.auth.currentUser;
    if (!user) throw new Error('Sign in with Google to save journal notes.');

    const cleanTitle = String(title || '').trim().slice(0, 80);
    const cleanBody = String(body || '').trim().slice(0, 400);
    const cleanAuthor = String(authorName || user.displayName || 'Adventurer').trim().slice(0, 40);
    const cleanZone = String(zoneId || 'oakhaven_city').trim().slice(0, 64);

    if (!cleanTitle || !cleanBody) {
      throw new Error('Please enter both a title and a note message.');
    }

    const now = Date.now();
    const record = {
      ownerId: user.uid,
      authorName: cleanAuthor,
      title: cleanTitle,
      body: cleanBody,
      zoneId: cleanZone,
      isPublic: Boolean(isPublic),
      createdAt: now,
      updatedAt: now,
    };

    try {
      const ref = await addDoc(collection(this.db, 'adventurerNotes'), record);
      return { id: ref.id, ...record };
    } catch (err) {
      this.handleFirestoreError(err, OperationType.CREATE, 'adventurerNotes');
    }
  }

  async deleteAdventurerNote(noteId) {
    if (!this.db || !this.auth?.currentUser || !noteId) return;
    const path = `adventurerNotes/${noteId}`;
    try {
      await deleteDoc(doc(this.db, 'adventurerNotes', noteId));
    } catch (err) {
      this.handleFirestoreError(err, OperationType.DELETE, path);
    }
  }
}
