import { useT, useLanguage, LANGUAGES } from '../i18n';
import drums from '../assets/drums_ensemble.png';
import appShot from '../assets/landing-app.jpg';
import './Landing.css';

const FEATURES = ['Write', 'Practice', 'Vox', 'Device'];

/**
 * Welkomstpagina voor wie niet is ingelogd. Het inlogformulier komt als
 * children binnen (AuthGate blijft de eigenaar) en staat bovenaan, zodat
 * bestaande gebruikers niet hoeven te zoeken.
 */
export default function Landing({ children, onTry, tryLabel }) {
  const t = useT();
  const { language, setLanguage } = useLanguage();

  return (
    <div className="landing" lang={language}>
      <nav className="landing-lang">
        {LANGUAGES.map((l) => (
          <button key={l.code} type="button" aria-pressed={language === l.code} onClick={() => setLanguage(l.code)}>
            {l.label}
          </button>
        ))}
      </nav>

      <header className="landing-hero">
        <div>
          <h1>Kendang Pasunanda</h1>
          <p className="landing-lead">{t('landingLead')}</p>
          <div className="landing-intro">
            <h2>{t('introTitle')}</h2>
            <p>{t('introBody')}</p>
          </div>
          <p className="landing-name">{t('landingName')}</p>
        </div>
        <div className="landing-form">{children}</div>
      </header>

      <div className="landing-stage">
        <img src={appShot} width="2560" height="1520" alt={t('landingShotAlt')} />
      </div>

      <section className="landing-features">
        {FEATURES.map((f) => (
          <div key={f}>
            <h2>{t(`landing${f}Title`)}</h2>
            <p>{t(`landing${f}Body`)}</p>
          </div>
        ))}
      </section>

      <section className="landing-drums">
        <img src={drums} width="1024" height="614" loading="lazy" alt="Ketipung, gedug, kumpyang, kutiplak" />
        <div>
          <h2>{t('landingDrumsTitle')}</h2>
          <p>{t('landingDrumsBody')}</p>
          <button type="button" className="landing-try" onClick={onTry}>{tryLabel ?? t('landingTry')}</button>
        </div>
      </section>

      <footer className="landing-footer">
        <p>{t('landingThanks')}</p>
        <p>
          <a href={`/privacy.html#${language}`}>{t('privacyLink')}</a>
          <span>{t('copyright')(new Date().getFullYear())}</span>
        </p>
      </footer>
    </div>
  );
}
