import { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useT, useLanguage } from '../i18n';
import Landing from './Landing';

export default function AuthGate({ children }) {
  const { user, loading, recoveryMode, entered, enterApp, signIn, signUp, signOut, resetPassword, setNewPassword } = useAuth();
  const [mode, setMode] = useState('signin'); // 'signin' | 'signup' | 'forgot'
  const [recoveryPw, setRecoveryPw] = useState('');
  const [recoveryPw2, setRecoveryPw2] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [busy, setBusy] = useState(false);
  const t = useT();
  const { language } = useLanguage();

  if (loading) {
    return (
      <div style={fullScreen}>
        <div style={{ color: '#94a3b8' }}>{t('authLoading')}</div>
      </div>
    );
  }

  if (recoveryMode) {
    const handleRecoverySubmit = async (e) => {
      e.preventDefault();
      setError('');
      setInfo('');
      if (recoveryPw.length < 6) { setError(t('pwMin6')); return; }
      if (recoveryPw !== recoveryPw2) { setError(t('pwMismatch')); return; }
      setBusy(true);
      try {
        const { error: err } = await setNewPassword(recoveryPw);
        if (err) throw err;
        setInfo(t('pwSavedLoggedIn'));
        setRecoveryPw('');
        setRecoveryPw2('');
      } catch (err) {
        setError(err?.message ?? t('somethingWrong'));
      } finally {
        setBusy(false);
      }
    };
    return (
      <div style={fullScreen}>
        <form onSubmit={handleRecoverySubmit} style={form}>
          <div style={title}>{t('recoveryTitle')}</div>
          <div style={subtitle}>{t('recoverySubtitle')}</div>
          <input type="password" autoComplete="new-password" placeholder={t('newPwPlaceholder')} value={recoveryPw} onChange={(e) => setRecoveryPw(e.target.value)} required minLength={6} style={input} autoFocus />
          <input type="password" autoComplete="new-password" placeholder={t('repeatPwPlaceholder')} value={recoveryPw2} onChange={(e) => setRecoveryPw2(e.target.value)} required minLength={6} style={input} />
          {error && <div style={errorBox}>{error}</div>}
          {info && <div style={infoBox}>{info}</div>}
          <button type="submit" disabled={busy} style={submitBtn}>{busy ? '…' : t('savePwBtn')}</button>
        </form>
      </div>
    );
  }

  if (user && entered) return children;

  if (user) {
    return (
      <Landing onTry={enterApp} tryLabel={t('openAppBtn')}>
        <form onSubmit={(e) => { e.preventDefault(); enterApp(); }} style={form}>
          <div style={title}>{t('welcomeBack')}</div>
          <div style={{ ...subtitle, overflowWrap: 'anywhere' }}>{t('signedInAs')(user.email)}</div>
          <button type="submit" style={submitBtn}>{t('openAppBtn')}</button>
          <button type="button" onClick={signOut} style={signupBtn}>{t('logoutBtn')}</button>
        </form>
      </Landing>
    );
  }

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setInfo('');
    setBusy(true);
    // Lees wat er echt in de velden staat: automatisch invullen door de browser
    // komt niet altijd als wijziging bij React binnen.
    const fields = new FormData(e.currentTarget);
    const email = String(fields.get('username') ?? '');
    const password = String(fields.get('password') ?? '');
    setEmail(email);
    if (mode !== 'forgot') setPassword(password);
    try {
      if (mode === 'signin') {
        const { error: err } = await signIn(email.trim(), password);
        if (err) throw err;
      } else if (mode === 'signup') {
        const { error: err } = await signUp(email.trim(), password);
        if (err) throw err;
        setInfo(t('accountCreated'));
      } else if (mode === 'forgot') {
        const { error: err } = await resetPassword(email.trim());
        if (err) throw err;
        setInfo(t('resetLinkSent'));
      }
    } catch (err) {
      setError(err?.code === 'invalid_credentials' ? t('wrongLogin') : err?.message ?? t('somethingWrong'));
    } finally {
      setBusy(false);
    }
  };

  const startSignup = () => {
    setMode('signup');
    setError('');
    setInfo('');
    const field = document.getElementById('auth-email');
    field?.scrollIntoView({ block: 'center' });
    field?.focus();
  };

  return (
    <Landing onTry={startSignup}>
      <form onSubmit={handleSubmit} style={form} autoComplete="on">
        <div style={title}>
          {mode === 'signin' && t('signinSubtitle')}
          {mode === 'signup' && t('signupSubtitle')}
          {mode === 'forgot' && t('forgotSubtitle')}
        </div>

        <input
          id="auth-email"
          aria-label={t('emailPlaceholder')}
          type="email"
          name="username"
          autoComplete="username"
          inputMode="email"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck="false"
          placeholder={t('emailPlaceholder')}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          style={input}
        />
        {mode !== 'forgot' && (
          <input
            type={showPassword ? 'text' : 'password'}
            name="password"
            aria-label={t('pwPlaceholder')}
            autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck="false"
            placeholder={t('pwPlaceholder')}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={6}
            style={input}
          />
        )}

        {mode !== 'forgot' && (
          <label style={showPwLabel}>
            <input type="checkbox" checked={showPassword} onChange={(e) => setShowPassword(e.target.checked)} />
            {t('showPassword')}
          </label>
        )}

        {error && <div role="alert" style={errorBox}>{error}</div>}
        {info && <div style={infoBox}>{info}</div>}

        {mode === 'signup' && (
          <div style={note}>
            {t('privacySignupNote')}{' '}
            <a href={`/privacy.html#${language}`} style={{ color: '#e2e8f0' }}>{t('privacyLink')}</a>
          </div>
        )}

        <button type="submit" disabled={busy} style={submitBtn}>
          {busy ? '…' : mode === 'signin' ? t('signinBtn') : mode === 'signup' ? t('signupBtn') : t('sendResetBtn')}
        </button>

        {mode !== 'forgot' && (
          <button
            type="button"
            onClick={() => { setMode(m => m === 'signin' ? 'signup' : 'signin'); setError(''); setInfo(''); }}
            style={signupBtn}
          >
            {mode === 'signin' ? t('toSignup') : t('toSignin')}
          </button>
        )}
        {mode === 'signin' && (
          <button
            type="button"
            onClick={() => { setMode('forgot'); setError(''); setInfo(''); }}
            style={switchBtn}
          >
            {t('forgotPwBtn')}
          </button>
        )}
        {mode === 'forgot' && (
          <button
            type="button"
            onClick={() => { setMode('signin'); setError(''); setInfo(''); }}
            style={switchBtn}
          >
            {t('backToSignin')}
          </button>
        )}
      </form>
    </Landing>
  );
}

const fullScreen = {
  display: 'flex', alignItems: 'center', justifyContent: 'center',
  height: '100dvh', background: '#0f172a',
};
const form = {
  display: 'flex', flexDirection: 'column', gap: '0.75rem',
  background: '#1e293b', border: '1px solid #334155',
  borderRadius: '8px', padding: '2rem', width: '100%', maxWidth: '380px',
};
const title = { color: '#e2e8f0', fontWeight: 'bold', fontSize: '1.1rem', textAlign: 'center' };
const subtitle = { color: '#94a3b8', fontSize: '0.85rem', textAlign: 'center', marginBottom: '0.5rem' };
const input = {
  background: '#0f172a', border: '1px solid #475569',
  borderRadius: '4px', color: '#e2e8f0', padding: '0.5rem 0.75rem',
  fontSize: '1rem', outline: 'none',
};
const showPwLabel = { display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#cbd5e1', fontSize: '0.9rem', cursor: 'pointer', padding: '0.2rem 0' };
const errorBox = { color: '#ef4444', fontSize: '0.8rem', textAlign: 'center' };
const infoBox = { color: '#22c55e', fontSize: '0.8rem', textAlign: 'center' };
const submitBtn = {
  background: '#1d4ed8', color: '#fff', border: 'none',
  borderRadius: '4px', padding: '0.6rem', fontSize: '1rem',
  cursor: 'pointer', fontWeight: 'bold',
};
const switchBtn = {
  background: 'transparent', color: '#94a3b8', border: 'none',
  fontSize: '0.9rem', cursor: 'pointer', padding: '0.4rem',
};
const note = { color: '#94a3b8', fontSize: '0.8rem', lineHeight: 1.45 };
const signupBtn = { ...switchBtn, color: '#e2e8f0', border: '1px solid #64748b', borderRadius: '4px', padding: '0.6rem' };
