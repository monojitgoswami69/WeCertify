/**
 * Authentication Store for WeCertify™ Next.js
 * Supports both Google OAuth SSO and Classic Credentials.
 */

import { create } from 'zustand';
import { useAppStore } from './useAppStore';
import { useHistoryStore } from './useHistoryStore';
import { apiFetch, bindApiAccount, getAuthToken } from '../lib/api-client';
import type { PlatformRole } from '../lib/access-role';

const API_BASE = '/api';
const TOKEN_KEY = 'certify_auth_token';
const SESSION_TOKEN_KEY = 'certify_session_token';
const USER_INFO_KEY = 'certify_user_info';
const REMEMBERED_USER_KEY = 'certify_remembered_username';

let inFlightVerifyPromise: Promise<boolean> | null = null;
let authRevision = 0;

function isUserProfile(value: unknown): value is UserProfile {
  if (!value || typeof value !== 'object') return false;
  const user = value as Partial<UserProfile>;
  return typeof user.userId === 'string' && typeof user.email === 'string' && typeof user.name === 'string';
}

function storeSession(user: UserProfile, rememberMe: boolean, rememberedEmail: string) {
  bindApiAccount(user.userId);
  try {
    if (rememberMe) localStorage.setItem(REMEMBERED_USER_KEY, rememberedEmail);
    else localStorage.removeItem(REMEMBERED_USER_KEY);
  } catch { /* Cookies still work when local storage is disabled. */ }
}

function clearLocalSession() {
  bindApiAccount(null);
  try {
    for (const key of [TOKEN_KEY, USER_INFO_KEY, 'credify_auth_token', 'credify_user_info']) localStorage.removeItem(key);
    for (const key of [SESSION_TOKEN_KEY, USER_INFO_KEY, 'credify_session_token', 'credify_user_info']) sessionStorage.removeItem(key);
  } catch { /* Private state in memory must be cleared regardless. */ }
  // Note: REMEMBERED_USER_KEY is kept so returning users have their username prefilled
  // Drop the previous user's workspace and Gmail connection so they never leak to the next session
  useAppStore.getState().reset();
  useAppStore.getState().setConnectedGoogleAccount(null);
  useHistoryStore.getState().clearHistory();
}

async function readError(response: Response, fallback: string): Promise<string> {
  const data = await response.json().catch(() => ({}));
  return typeof data.detail === 'string' ? data.detail : fallback;
}

export interface UserProfile {
  userId: string;
  email: string;
  name: string;
  issuedByName: string;
  picture: string | null;
  role: 'user' | 'admin';
  platformRole?: PlatformRole;
  canIssueCertificates?: boolean;
}

interface AuthState {
  isAuthenticated: boolean;
  isLoading: boolean;
  user: UserProfile | null;

  login: (email: string, password: string, rememberMe: boolean) => Promise<boolean>;
  loginWithGoogle: (credential?: string, accessToken?: string, rememberMe?: boolean) => Promise<boolean>;
  updateProfile: (patch: { name?: string; issuedByName?: string }) => Promise<void>;
  logout: () => Promise<void>;
  checkAuth: () => Promise<boolean>;
  initialize: () => void;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  isAuthenticated: false,
  isLoading: true,
  user: null,

  login: async (email: string, password: string, rememberMe: boolean): Promise<boolean> => {
    const response = await fetch(`${API_BASE}/auth/login`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Certify-Request': '1' },
      body: JSON.stringify({ email, password, rememberMe }),
    });

    if (!response.ok) throw new Error(await readError(response, 'Invalid email or password'));

    const data = await response.json();
    if (!isUserProfile(data.user)) {
      throw new Error('Sign-in response was incomplete');
    }
    authRevision++;
    inFlightVerifyPromise = null;
    clearLocalSession();
    storeSession(data.user, rememberMe, email);
    set({ isAuthenticated: true, user: data.user, isLoading: false });
    sessionChannel?.postMessage('changed');
    return true;
  },

  loginWithGoogle: async (credential?: string, accessToken?: string, rememberMe = true): Promise<boolean> => {
    const response = await fetch(`${API_BASE}/auth/google`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Certify-Request': '1' },
      body: JSON.stringify({ credential, accessToken, rememberMe }),
    });

    if (!response.ok) throw new Error(await readError(response, 'Google sign-in failed'));

    const data = await response.json();
    if (!isUserProfile(data.user)) {
      throw new Error('Google sign-in response was incomplete');
    }
    authRevision++;
    inFlightVerifyPromise = null;
    clearLocalSession();
    storeSession(data.user, rememberMe, data.user.email);
    set({ isAuthenticated: true, user: data.user, isLoading: false });
    sessionChannel?.postMessage('changed');
    return true;
  },

  updateProfile: async (patch) => {
    const owner = get().user?.userId;
    if (!owner) throw new Error('You are not signed in');
    const response = await apiFetch(`${API_BASE}/user/profile`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!response.ok) throw new Error(await readError(response, 'Failed to update profile'));
    const data = await response.json();
    if (!isUserProfile(data.user)) throw new Error('Profile response was incomplete');
    if (get().user?.userId !== owner || data.user.userId !== owner) throw new Error('The signed-in account changed.');
    set({ user: data.user });
  },

  logout: async () => {
    const response = await apiFetch(`${API_BASE}/auth/logout`, { method: 'POST' });
    if (!response.ok && response.status !== 401) throw new Error('Could not confirm sign-out. Try again.');
    authRevision++;
    inFlightVerifyPromise = null;
    clearLocalSession();
    set({ isAuthenticated: false, user: null, isLoading: false });
    sessionChannel?.postMessage('changed');
  },

  checkAuth: async (): Promise<boolean> => {
    if (inFlightVerifyPromise) return inFlightVerifyPromise;

    const revision = authRevision;
    inFlightVerifyPromise = (async () => {
      try {
        const token = getAuthToken();
        const response = await fetch(`${API_BASE}/auth/verify`, {
          credentials: 'same-origin',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (revision !== authRevision) return get().isAuthenticated;
        if (response.status === 401 || response.status === 403) {
          clearLocalSession();
          set({ isAuthenticated: false, user: null, isLoading: false });
          return false;
        }
        if (response.ok) {
          const data = await response.json();
          if (revision !== authRevision) return get().isAuthenticated;
          if (isUserProfile(data.user)) {
            if (get().user && get().user?.userId !== data.user.userId) clearLocalSession();
            bindApiAccount(data.user.userId);
            set({ isAuthenticated: true, isLoading: false, user: data.user });
            return true;
          }
        }
      } catch {
        // A transient failure should leave a previously verified session intact.
      } finally {
        if (revision === authRevision) {
          inFlightVerifyPromise = null;
          set({ isLoading: false });
        }
      }
      return get().isAuthenticated;
    })();
    return inFlightVerifyPromise;
  },

  initialize: async () => {
    if (typeof window === 'undefined' || get().isAuthenticated) return;
    set({ isLoading: true });
    await get().checkAuth();
  },
}));

const sessionChannel = typeof window !== 'undefined' && typeof BroadcastChannel === 'function' ? new BroadcastChannel('certify-session') : null;
sessionChannel?.addEventListener('message', () => {
  authRevision++;
  inFlightVerifyPromise = null;
  clearLocalSession();
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: true });
  void useAuthStore.getState().checkAuth();
});
