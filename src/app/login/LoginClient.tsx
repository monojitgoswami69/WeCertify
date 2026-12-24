'use client';

import { useState, useEffect, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import Image from 'next/image';
import Link from 'next/link';
import { Eye, EyeOff } from 'lucide-react';
import { GoogleLogin, GoogleOAuthProvider } from '@react-oauth/google';
import { useAuthStore } from '../../store/useAuthStore';
import { signedInHome } from '../../lib/access-role';
import { useGoogleClientId } from '../../components/account/GoogleClientConfig';

function LoginPageInner() {
  const clientId = useGoogleClientId();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isCheckingSession, setIsCheckingSession] = useState(true);

  const { user, isAuthenticated, isLoading: authLoading, initialize, login, loginWithGoogle } = useAuthStore();
  const router = useRouter();

  useEffect(() => {
    try {
      const savedUser = localStorage.getItem('certify_remembered_username');
      if (savedUser) {
        setEmail(savedUser);
        setRememberMe(true);
      }
    } catch {
      // Sign-in still works when browser storage is unavailable.
    }
    initialize();
  }, [initialize]);

  useEffect(() => {
    if (!authLoading) {
      if (isAuthenticated) {
        const next = new URLSearchParams(window.location.search).get('returnTo') ?? '';
        const destination =
          /^\/(?:dashboard|editor|admin)(?:\?[^#]*)?$/.test(next) || /^\/track\/[a-f0-9-]{36}$/i.test(next)
            ? next
            : signedInHome(user?.platformRole);
        router.replace(destination);
      } else {
        setIsCheckingSession(false);
      }
    }
  }, [authLoading, isAuthenticated, user?.platformRole, router]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);

    try {
      await login(email, password, rememberMe);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  if (isCheckingSession && (authLoading || isAuthenticated)) {
    return (
      <div className="min-h-dvh bg-white flex items-center justify-center px-6">
        <div className="flex items-center gap-3 rounded-full bg-white border border-app-border px-5 py-3 text-sm text-stone-700" role="status">
          <div className="size-4 rounded-full border-2 border-primary-200 border-t-primary-600 animate-spin" />
          <span>Checking session…</span>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-dvh bg-white text-stone-900 flex flex-col relative overflow-x-hidden">
      <header className="w-full max-w-6xl mx-auto px-6 py-5 flex items-center justify-between relative z-10">
        <Link href="/" className="inline-flex items-center gap-2.5 text-stone-900 hover:opacity-80 transition-opacity">
          <Image src="/art/voxel-mark.svg" alt="" width={32} height={32} className="size-8 object-contain" priority />
          <span className="font-sans text-xl font-bold tracking-tight">WeCertify</span>
        </Link>
        <Link href="/" className="brick-btn-soft rounded-full px-4 py-1.5 text-sm font-medium">
          Home
        </Link>
      </header>

      <main className="flex-1 flex items-center justify-center px-4 py-8 sm:py-12 relative">
        {/* Decorative floating voxel artifacts (desktop) */}
        <img
          src="/art/voxel-diploma.svg"
          alt=""
          aria-hidden="true"
          className="hidden lg:block voxel-sticker voxel-bob w-28 absolute left-[10%] top-[24%]"
          style={{ '--r': '-10deg' } as React.CSSProperties}
        />
        <img
          src="/art/voxel-seal.svg"
          alt=""
          aria-hidden="true"
          className="hidden lg:block voxel-sticker voxel-bob-delay w-20 absolute right-[12%] top-[22%]"
          style={{ '--r': '9deg' } as React.CSSProperties}
        />
        <img
          src="/art/voxel-star.svg"
          alt=""
          aria-hidden="true"
          className="hidden lg:block voxel-sticker voxel-bob w-11 absolute right-[16%] bottom-[22%]"
          style={{ '--r': '-12deg' } as React.CSSProperties}
        />

        <div className="w-full max-w-sm relative z-10">
          <div className="text-center mb-7">
            <img src="/art/voxel-rosette.svg" alt="" className="w-12 h-12 mx-auto mb-4 voxel-sticker" />
            <h1 className="page-title">
              Welcome back
            </h1>
            <p className="mt-1.5 text-sm text-stone-500">
              {clientId ? 'Use your approved Google account or admin password.' : 'Sign in with your administrator account.'}
            </p>
          </div>

          {error && (
            <p
              role="alert"
              className="mb-5 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
            >
              {error}
            </p>
          )}

          {clientId && (
            <div className="mb-6 flex flex-col items-center">
              <GoogleLogin
                onSuccess={(credentialResponse) => {
                  if (!credentialResponse.credential) {
                    setError('Google did not return a sign-in credential.');
                    return;
                  }
                  setError('');
                  setIsLoading(true);
                  loginWithGoogle(credentialResponse.credential, undefined, rememberMe)
                    .catch((err: unknown) => {
                      setError(err instanceof Error ? err.message : 'Google sign-in failed.');
                    })
                    .finally(() => setIsLoading(false));
                }}
                onError={() => setError('Google sign-in was cancelled.')}
                width="256"
                text="continue_with"
                shape="pill"
                size="large"
              />
              <div className="w-full flex items-center gap-3 mt-6">
                <div className="h-px flex-1 bg-app-border" />
                <span className="text-xs font-medium text-stone-500">Admin password</span>
                <div className="h-px flex-1 bg-app-border" />
              </div>
            </div>
          )}

          <form className="space-y-4" onSubmit={handleSubmit}>
            <div>
              <label className="block text-sm font-medium text-stone-900 mb-1.5" htmlFor="email">
                Email
              </label>
              <input
                className="form-control-text w-full bg-app-surface border border-app-border rounded-xl px-3.5 py-2.5 text-stone-900 placeholder:text-stone-400 transition-colors hover:border-stone-300 focus:bg-white focus:border-primary-600"
                id="email"
                name="email"
                placeholder="you@example.com"
                type="email"
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-stone-900 mb-1.5" htmlFor="password">
                Password
              </label>
              <div className="relative">
                <input
                  className="form-control-text w-full bg-app-surface border border-app-border rounded-xl px-3.5 py-2.5 pr-11 text-stone-900 placeholder:text-stone-400 transition-colors hover:border-stone-300 focus:bg-white focus:border-primary-600"
                  id="password"
                  name="password"
                  placeholder="Enter your password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
                <button
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-stone-400 hover:text-stone-900 transition-colors p-1 rounded-lg cursor-pointer"
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <div className="flex items-center gap-2 pt-0.5">
              <input
                type="checkbox"
                id="remember"
                name="remember"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
                className="size-4 rounded border-stone-300 accent-primary-600 cursor-pointer"
              />
              <label htmlFor="remember" className="text-sm text-stone-500 cursor-pointer select-none">
                Remember me
              </label>
            </div>

            <button
              className="brick-btn-dark w-full min-h-11 font-semibold rounded-full text-sm disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer mt-2"
              type="submit"
              disabled={isLoading}
            >
              {isLoading ? 'Signing in…' : 'Sign in'}
            </button>
          </form>

          <nav aria-label="Legal" className="mt-6 pt-5 border-t border-app-border flex justify-center gap-5 text-xs text-stone-500">
            <Link href="/privacy" className="hover:text-stone-900 underline underline-offset-2">Privacy Policy</Link>
            <Link href="/terms" className="hover:text-stone-900 underline underline-offset-2">Terms of Service</Link>
          </nav>
        </div>
      </main>
    </div>
  );
}

export default function LoginPage() {
  const clientId = useGoogleClientId();
  if (!clientId) return <LoginPageInner />;
  return (
    <GoogleOAuthProvider clientId={clientId}>
      <LoginPageInner />
    </GoogleOAuthProvider>
  );
}
