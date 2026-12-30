/**
 * Firebase integration for Cloudex-OS.
 *
 * Configuration comes from `VITE_FIREBASE_*` environment variables at build
 * time (see apps/web/.env.example). When they are absent the site runs in
 * LOCAL MODE: the sign-in page explains what is missing, and the Windows 7
 * section stays reachable so the emulator can be tested without a backend.
 *
 * Only client-side Firebase Auth is used here. Firestore/Storage are not
 * initialized — the emulator's virtual disks live in browser storage
 * (OPFS/IndexedDB), never in the cloud.
 */
import { initializeApp, type FirebaseApp } from "firebase/app";
import {
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  sendPasswordResetEmail,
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

export function readFirebaseConfig(): FirebaseConfig | null {
  const env = import.meta.env;
  const { VITE_FIREBASE_API_KEY, VITE_FIREBASE_AUTH_DOMAIN, VITE_FIREBASE_PROJECT_ID, VITE_FIREBASE_APP_ID } =
    env;
  if (
    !VITE_FIREBASE_API_KEY ||
    !VITE_FIREBASE_AUTH_DOMAIN ||
    !VITE_FIREBASE_PROJECT_ID ||
    !VITE_FIREBASE_APP_ID
  ) {
    return null;
  }
  return {
    apiKey: VITE_FIREBASE_API_KEY,
    authDomain: VITE_FIREBASE_AUTH_DOMAIN,
    projectId: VITE_FIREBASE_PROJECT_ID,
    appId: VITE_FIREBASE_APP_ID,
    storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  };
}

export const firebaseConfig = readFirebaseConfig();
export const isFirebaseConfigured = firebaseConfig !== null;

let cachedAuth: Auth | null = null;

export function getFirebaseAuth(): Auth | null {
  if (!firebaseConfig) return null;
  if (!cachedAuth) {
    const app: FirebaseApp = initializeApp(firebaseConfig);
    cachedAuth = getAuth(app);
  }
  return cachedAuth;
}

/** React hook exposing the signed-in user (null when signed out / local mode). */
export function useAuth(): { user: User | null; ready: boolean; configured: boolean } {
  const [user, setUser] = useState<User | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const auth = getFirebaseAuth();
    if (!auth) {
      setReady(true);
      return;
    }
    const unsubscribe = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setReady(true);
    });
    return unsubscribe;
  }, []);

  return { user, ready, configured: isFirebaseConfigured };
}

export async function signInWithEmail(email: string, password: string): Promise<void> {
  const auth = getFirebaseAuth();
  if (!auth) throw new Error("Firebase is not configured on this deployment.");
  await signInWithEmailAndPassword(auth, email, password);
}

export async function createAccountWithEmail(email: string, password: string): Promise<void> {
  const auth = getFirebaseAuth();
  if (!auth) throw new Error("Firebase is not configured on this deployment.");
  await createUserWithEmailAndPassword(auth, email, password);
}

export async function requestPasswordReset(email: string): Promise<void> {
  const auth = getFirebaseAuth();
  if (!auth) throw new Error("Firebase is not configured on this deployment.");
  await sendPasswordResetEmail(auth, email);
}

export async function signInWithGoogle(): Promise<void> {
  const auth = getFirebaseAuth();
  if (!auth) throw new Error("Firebase is not configured on this deployment.");
  const provider = new GoogleAuthProvider();
  await signInWithPopup(auth, provider);
}

export async function signOut(): Promise<void> {
  const auth = getFirebaseAuth();
  if (!auth) return;
  await firebaseSignOut(auth);
}
