'use client';

import { createContext, useContext, type ReactNode } from 'react';

const GoogleClient = createContext('');

export function GoogleClientConfig({ id, children }: { id: string; children: ReactNode }) {
  return <GoogleClient.Provider value={id}>{children}</GoogleClient.Provider>;
}

export function useGoogleClientId() { return useContext(GoogleClient); }
