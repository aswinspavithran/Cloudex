/**
 * Firebase integration for Cloudex-OS.
 *
 * Configuration: the Cloudex project's own values are built in as defaults
 * (supplied by the project owner). `VITE_FIREBASE_*` env vars override them
 * for custom deployments. These are PUBLIC client identifiers by design —
 * Firebase web API keys identify the project, they do not authorize access;
 * access control lives in Firebase Auth + the Firestore security rules.
 * Real secrets (service-account keys) never appear here.
 *
 * Auth sessions persist (browserLocalPersistence — restore on reload),
 * and the app is initialized exactly once.
 */
import { initializeApp, type FirebaseApp } from "firebase/app";
import {
  browserLocalPersistence,
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  sendPasswordResetEmail,
  setPersistence,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  type Auth,
  type User,
} from "firebase/auth";
import { useEffect, useState } from "react";

export interface FirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  storageBucket?: string;
  messagingSenderId?: string;
}

/** The Cloudex-OS Firebase project (public identifiers, safe to embed). */
export const DEFAULT_FIREBASE_CONFIG: FirebaseConfig = {
  apiKey: "AIzaSyAtQuri3xhBBj0QImhuTmCeN8-Jf8v1HGY",
  authDomain: "cloudex-os.firebaseapp.com",
  projectId: "cloudex-os",
  appId: "1:43707523812:web:f753d9c17da870813702f1",
  storageBucket: "cloudex-os.firebasestorage.app",
  messagingSenderId: "43707523812",
};

export function readFirebaseConfig(): FirebaseConfig | null {
  const env = import.meta.env;
  const { VITE_FIREBASE_API_KEY, VITE_FIREBASE_AUTH_DOMAIN, VITE_FIREBASE_PROJECT_ID, VITE_FIREBASE_APP_ID } =
    env;
  if (
    VITE_FIREBASE_API_KEY &&
    VITE_FIREBASE_AUTH_DOMAIN &&
    VITE_FIREBASE_PROJECT_ID &&
    VITE_FIREBASE_APP_ID
  ) {
    return {
      apiKey: VITE_FIREBASE_API_KEY,
      authDomain: VITE_FIREBASE_AUTH_DOMAIN,
      projectId: VITE_FIREBASE_PROJECT_ID,
      appId: VITE_FIREBASE_APP_ID,
      storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET,
      messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID,
    };
  }
  return { ...DEFAULT_FIREBASE_CONFIG };
}

export const firebaseConfig = readFirebaseConfig();
export const isFirebaseConfigured = firebaseConfig !== null;

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;
let persistencePromise: Promise<void> | null = null;

/** The single Firebase app instance (never initialize twice). */
export function getFirebaseApp(): FirebaseApp {
  if (!cachedApp) {
    cachedApp = initializeApp(firebaseConfig as FirebaseConfig);
  }
  return cachedApp;
}

export function getFirebaseAuth(): Auth {
  if (!cachedAuth) {
    cachedAuth = getAuth(getFirebaseApp());
    // Persistent sessions (explicit, per the product requirement).
    persistencePromise = setPersistence(cachedAuth, browserLocalPersistence).catch(() => undefined);
  }
  return cachedAuth;
}

/** Resolved when the persistence layer is ready (or failed silently). */
export function authPersistenceReady(): Promise<void> | null {
  return persistencePromise;
}

/** React hook exposing the signed-in user (null when signed out). */
export function useAuth(): { user: User | null; ready: boolean; configured: boolean } {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const auth = getFirebaseAuth();
    const unsubscribe = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setReady(true);
    });
    return unsubscribe;
  }, []);

  return { user, ready, configured: isFirebaseConfigured };
}

export async function signInWithEmail(email: string, password: string): Promise<void> {
  await signInWithEmailAndPassword(getFirebaseAuth(), email, password);
}

export async function createAccountWithEmail(email: string, password: string): Promise<void> {
  await createUserWithEmailAndPassword(getFirebaseAuth(), email, password);
}

export async function requestPasswordReset(email: string): Promise<void> {
  await sendPasswordResetEmail(getFirebaseAuth(), email);
}

export async function signInWithGoogle(): Promise<void> {
  const provider = new GoogleAuthProvider();
  await signInWithPopup(getFirebaseAuth(), provider);
}

export async function signOut(): Promise<void> {
  await firebaseSignOut(getFirebaseAuth());
}
