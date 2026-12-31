import { createContext, useContext, useEffect, useState } from 'react';
import { supabase } from '../lib/supabaseClient';

const AuthContext = createContext(null);

// Een nieuw bezoek begint op het hoofdscherm, ook als je nog bent ingelogd.
// Alleen herladen (door jou, of door de service worker na een update) brengt je
// terug in de app: anders raak je midden in het werk je plek kwijt.
const ENTERED_KEY = 'kendangEntered';

function storeEntered(entered) {
  try {
    if (entered) sessionStorage.setItem(ENTERED_KEY, '1');
    else sessionStorage.removeItem(ENTERED_KEY);
  } catch { /* opslag geblokkeerd: dan alleen na herladen opnieuw openen */ }
}

function initialEntered() {
  try {
    const isReload = performance.getEntriesByType('navigation')[0]?.type === 'reload';
    return isReload && sessionStorage.getItem(ENTERED_KEY) === '1';
  } catch {
    return false;
  }
}

export function AuthProvider({ children }) {
  const [session, setSession] = useState(null);
  const [loading, setLoading] = useState(true);
  // True between PASSWORD_RECOVERY event and a successful updateUser({ password }).
  // While true the AuthGate forces the user to pick a new password before reaching the app.
  const [recoveryMode, setRecoveryMode] = useState(false);
  // False = hoofdscherm tonen, true = door naar de app (zodra er een gebruiker is).
  const [entered, setEntered] = useState(initialEntered);

  useEffect(() => { storeEntered(entered); }, [entered]);

  useEffect(() => {
    let mounted = true;

    supabase.auth.getSession().then(({ data }) => {
      if (!mounted) return;
      setSession(data.session ?? null);
      setLoading(false);
    });

    const { data: listener } = supabase.auth.onAuthStateChange((event, newSession) => {
      setSession(newSession ?? null);
      if (event === 'PASSWORD_RECOVERY') {
        setRecoveryMode(true);
        setEntered(true); // na het nieuwe wachtwoord meteen door
      }
      if (event === 'SIGNED_OUT') setEntered(false);
    });

    return () => {
      mounted = false;
      listener?.subscription?.unsubscribe();
    };
  }, []);

  const value = {
    session,
    user: session?.user ?? null,
    loading,
    recoveryMode,
    entered,
    enterApp: () => setEntered(true),
    signIn: async (email, password) => {
      // Vooraf, zodat het hoofdscherm niet even opflitst tussen inloggen en app.
      setEntered(true);
      const result = await supabase.auth.signInWithPassword({ email, password });
      if (result.error) setEntered(false);
      return result;
    },
    signUp: (email, password) => supabase.auth.signUp({ email, password }),
    signOut: () => supabase.auth.signOut(),
    resetPassword: (email) => supabase.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin,
    }),
    setNewPassword: async (newPassword) => {
      const result = await supabase.auth.updateUser({ password: newPassword });
      if (!result.error) setRecoveryMode(false);
      return result;
    },
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
