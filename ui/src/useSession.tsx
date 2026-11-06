import { createContext, useContext, useMemo, useState } from 'react';
import type { PropsWithChildren } from 'react';
import type { Session } from './types';

const SessionContext = createContext<Session | null>(null);
export function SessionProvider({ children }: PropsWithChildren): React.JSX.Element {
  const [credential, setCredential] = useState<string | null>(null);
  const value = useMemo<Session>(() => ({ credential, login: value => setCredential(value.trim() || null), logout: () => setCredential(null) }), [credential]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
export function useSession(): Session { const value = useContext(SessionContext); if (!value) throw new Error('session_provider_required'); return value; }
