import { useState, useRef, useEffect, useCallback, Fragment } from 'react';
import { useEdition } from './edition/EditionContext.jsx';
import './App.css';
import { createEmptyPattern, writeSymbolToPattern, getHandForSound, generateEmptySlots, SYMBOL_REST, sanitizePattern } from './engine/patternLogic';
import { encodeData, decodeData } from './utils/serialize';
import PatternEditor from './components/PatternEditor';
import SongMap from './components/SongMap';
import DrumPad from './components/DrumPad';
import { exportSequencerToPDF, DEFAULT_PDF_SETTINGS } from './utils/export';
import { useTemplates } from './hooks/useTemplates';
import { AudioScheduler } from './engine/AudioScheduler';
import { SamplePlayer, DEFAULT_SOUND_SETTINGS, migrateSoundSettings } from './engine/SamplePlayer';
import { packRegistry } from './engine/PackRegistry';
import { loadNotationFont } from './engine/notationFont';
import { errorLog } from './utils/errorLog';
import { useT, useLanguage, LANGUAGES } from './i18n';
import { useSongs } from './hooks/useSongs';
import { loadSong as loadSongFromCloud } from './services/songRepo';
import { useSnippets } from './hooks/useSnippets';
import { useAuth } from './context/AuthContext';
import { useTheme } from './context/ThemeContext';
import MigrationDialog from './components/MigrationDialog';

// Dunne line-iconen voor de bibliotheek/menu's
const ChevronIcon = ({ collapsed, color = 'currentColor', size = 9 }) => (
  <svg width={size} height={size} viewBox="0 0 10 10" fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, transform: collapsed ? 'rotate(-90deg)' : 'none', transition: 'transform 0.15s' }}><path d="M2 3.5l3 3 3-3" /></svg>
);

// Inline trash icon — uses currentColor so the parent button's `color` actually applies.
const TrashIcon = ({ size = 14, style }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={style}>
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    <path d="M10 11v6" />
    <path d="M14 11v6" />
    <path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2" />
  </svg>
);

// ── Instrument-toggle iconen (kendang / stem) ──────────────────────────────
// Door de gebruiker aangeleverde artwork, monochroom gemaakt via een CSS-mask: de
// vorm uit de SVG wordt gevuld met `color`, zodat het icoon met de skin meekleurt.
// De SVG's (public/icons/*-mono.svg) hebben geen achtergrond en een strakke viewBox.
const maskedIcon = (url) => ({ color = 'currentColor', size = 40, style }) => (
  <span
    aria-hidden="true"
    style={{
      display: 'inline-block', width: size, height: size, flexShrink: 0,
      backgroundColor: color,
      WebkitMaskImage: `url(${url})`, maskImage: `url(${url})`,
      WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
      WebkitMaskPosition: 'center', maskPosition: 'center',
      WebkitMaskSize: 'contain', maskSize: 'contain',
      ...style,
    }}
  />
);
const KendangIcon = maskedIcon('/icons/kendang-mono.svg');
const VoiceIcon = maskedIcon('/icons/voice-mono.svg');

// Safari/WebKit onderrapporteert AudioContext.outputLatency. Gemeten op interne
// Mac-speakers (zelfde hardware): Chrome ~32ms, Safari ~15,8ms → ~16ms te laag.
// Daardoor compenseert de cursor te weinig en voelt het geluid te laat. Op WebKit
// tellen we er een vaste correctie bij op zodat cursor en geluid samenvallen —
// automatisch, zonder dat de gebruiker iets hoeft in te stellen. (navigator.vendor
// is 'Apple Computer, Inc.' op Safari én iOS WKWebView, 'Google Inc.' op Chrome.)
const IS_WEBKIT = typeof navigator !== 'undefined' && /Apple/.test(navigator.vendor || '');
const WEBKIT_LATENCY_CORRECTION_MS = 16;

// Heeft de song echte noten? (een leeg patroon heeft alleen '' of '.'-rusten.)
// Gebruikt om een nieuwe, nog niet opgeslagen song pas automatisch in de cloud aan
// te maken zodra er daadwerkelijk inhoud is — geen lege doodles in de bibliotheek.
const slotHasNote = (v) => v != null && v !== '' && v !== '.';
const songHasContent = (sng) =>
  Array.isArray(sng) && sng.some((p) =>
    ['anak', 'indung'].some((tr) =>
      Array.isArray(p?.[tr]) && p[tr].some((s) => s && (slotHasNote(s.top) || slotHasNote(s.bottom)))
    )
  );

function App() {
  const t = useT();
  const { theme, setTheme, skins } = useTheme();
  const { language, setLanguage } = useLanguage();

  const [song, setSong] = useState(() => {
    try {
      const saved = localStorage.getItem('kendangCurrentSong');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed.map(sanitizePattern);
      }
    } catch {}
    return [createEmptyPattern(t('defaultSectionName'))];
  });
  const [activePatternId, setActivePatternId] = useState(() => {
    try {
      return localStorage.getItem('kendangCurrentPatternId') || song[0]?.id;
    } catch {}
    return song[0]?.id;
  });
  // Initialize with a default slot (Anak, slot 0) so the user can immediately start tapping without clicking the grid first.
  const [activeSlot, setActiveSlot] = useState({ patternId: song[0].id, trackId: 'anak', startIndex: 0, endIndex: 0 }); 
  const [clipboard, setClipboard] = useState(null);
  
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);
  
  // Audio Transport State
  const [bpm, setBpm] = useState(() => {
    const saved = localStorage.getItem('kendangBpm');
    return saved ? parseInt(saved, 10) || 60 : 60;
  });
  useEffect(() => { localStorage.setItem('kendangBpm', String(bpm)); }, [bpm]);
  const [realtimeBpm, setRealtimeBpm] = useState(null); // null = not playing or no automation
  const [bpmEditing, setBpmEditing] = useState(false);
  const [bpmInput, setBpmInput] = useState('');
  const bpmDragRef = useRef(null); // { startY, moved } voor sleep-tempo in de header
  const [bpmAdjusting, setBpmAdjusting] = useState(false); // sleep je nu aan het globale tempo?
  const [isPlaying, setIsPlaying] = useState(false);
  const [cursorNudge, setCursorNudge] = useState(0); // telt elke cursorsprong, zodat de regel meescrollt
  const [isRecording, setIsRecording] = useState(false);
  const loopingPatternIdRef = useRef(null);
  const [loopRange, setLoopRange] = useState(null); // { patternId, startSlot, endSlot } local slots
  const loopRangeRef = useRef(null);
  const [loopedSections, setLoopedSections] = useState([]); // patternIds die in de section-loop zitten
  const [soundsLoading, setSoundsLoading] = useState(true); // tot elke klank speelbaar is
  const startPendingRef = useRef(false); // Play ingedrukt terwijl we nog op het geluid wachten
  const audioCheckRef = useRef(null); // lopende controle of het geluid echt start
  const audioReplacedRef = useRef(false); // context hoogstens één keer vervangen
  const [mutedTrack, setMutedTrack] = useState(null); // null | 'anak' | 'indung'
  const mutedTrackRef = useRef(null);
  const [metronomeMode, setMetronomeMode] = useState(''); // '' | '4' | '8' | 'click' | 'precount'
  const [metronomeVolume, setMetronomeVolume] = useState(0.7);
  const [isLocked, setIsLocked] = useState(true);
  const [isPulsing, setIsPulsing] = useState(false);

  // ── Editie-gate ───────────────────────────────────────────────────────
  // canEdit bepaalt of edit mode bereikbaar is. Performance: nooit; Full: wel.
  const { canEdit } = useEdition();

  // Performance-editie: edit mode is onbereikbaar — houd de app vergrendeld
  // (vangnet, mocht isLocked ergens toch op false komen te staan).
  useEffect(() => {
    if (!canEdit && !isLocked) setIsLocked(true);
  }, [canEdit, isLocked]);

  // Upsell wanneer een Performance-gebruiker wil bewerken.
  // TODO: hier komt de StoreKit in-app aankoopflow — na geslaagde aankoop → unlockFull().
  const handleUpsell = () => {
    showToast(t('editFullVersionToast'));
  };
  const schedulerRef = useRef(null);
  const samplerRef = useRef(null);

  // Actieve packs (geladen tijdens init useEffect via packRegistry).
  const [notationPack, setNotationPack] = useState(null);
  const [instrumentPack, setInstrumentPack] = useState(null);
  const [, setVoicePack] = useState(null);

  // Ref voor scheduler-callbacks die buiten React's render cycle draaien.
  const instrumentPackRef = useRef(null);
  useEffect(() => { instrumentPackRef.current = instrumentPack; }, [instrumentPack]);

  // Welke voice pack wordt geactiveerd zodra de user op vox toggelt.
  // Default is sunda-vox-werner.
  const [voicePackId, setVoicePackId] = useState(() => localStorage.getItem('kendangVoicePackId') || 'sunda-vox-werner');
  useEffect(() => {
    if (voicePackId) localStorage.setItem('kendangVoicePackId', voicePackId);
    else localStorage.removeItem('kendangVoicePackId');
  }, [voicePackId]);

  // Welke notatie-font + glyph-mapping. Default neodamina-werner.
  const [notationPackId, setNotationPackId] = useState(() => localStorage.getItem('kendangNotationPackId') || 'neodamina-werner');
  useEffect(() => {
    localStorage.setItem('kendangNotationPackId', notationPackId);
  }, [notationPackId]);

  // Beschikbare packs voor de selector-UI (uit public/packs/index.json).
  const [availablePacks, setAvailablePacks] = useState({ instrument: [], voice: [], notation: [] });
  useEffect(() => {
    let cancelled = false;
    packRegistry.discoverAll()
      .then(g => { if (!cancelled) setAvailablePacks(g); })
      .catch(e => errorLog.warn('App', 'pack discovery failed', e?.message || String(e)));
    return () => { cancelled = true; };
  }, []);

  // Notation pack laden + font registreren bij wisseling.
  useEffect(() => {
    if (!notationPackId) return;
    let cancelled = false;
    (async () => {
      try {
        const np = await packRegistry.load(notationPackId);
        if (cancelled) return;
        loadNotationFont(np);
        setNotationPack(np);
      } catch (e) {
        errorLog.error('App', 'notation pack load failed', `${notationPackId} — ${e?.message || String(e)}`);
      }
    })();
    return () => { cancelled = true; };
  }, [notationPackId]);

  // Voice pack laden zodra het instrument klaar is — en herladen bij wisseling.
  // Wordt expres apart van de init-useEffect gehouden zodat een runtime-switch
  // zonder remount kan.
  useEffect(() => {
    if (!instrumentPack) return;
    if (!voicePackId) {
      samplerRef.current?.setVoicePack(null);
      setVoicePack(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const vp = await packRegistry.load(voicePackId);
        if (cancelled) return;
        samplerRef.current?.setVoicePack(vp);
        setVoicePack(vp);
      } catch (e) {
        errorLog.error('App', 'voice pack load failed', `${voicePackId} — ${e?.message || String(e)}`);
      }
    })();
    return () => { cancelled = true; };
  }, [voicePackId, instrumentPack]);

  // Sample set: 'kendang' of 'vox'
  const [sampleSet, setSampleSet] = useState(() => localStorage.getItem('kendangSampleSet') || 'kendang');
  const sampleSetRef = useRef(sampleSet);
  useEffect(() => {
    sampleSetRef.current = sampleSet;
    localStorage.setItem('kendangSampleSet', sampleSet);
    samplerRef.current?.setSampleSet(sampleSet);
  }, [sampleSet]);


  // Sound settings — per-track gain + pitch per geluid. Legacy flat-shape
  // wordt door migrateSoundSettings naar het nieuwe schema gebracht.
  const [soundSettings, setSoundSettings] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('kendangSoundSettings'));
      return migrateSoundSettings(saved || DEFAULT_SOUND_SETTINGS);
    } catch { return migrateSoundSettings(DEFAULT_SOUND_SETTINGS); }
  });
  const soundSettingsRef = useRef(soundSettings);
  useEffect(() => {
    soundSettingsRef.current = soundSettings;
    localStorage.setItem('kendangSoundSettings', JSON.stringify(soundSettings));
    samplerRef.current?.updateSettings(soundSettings);
  }, [soundSettings]);

  // Track volumes
  const [trackVolumes, setTrackVolumes] = useState({ anak: 1.0, indung: 1.0 });
  const trackVolumesRef = useRef({ anak: 1.0, indung: 1.0 });
  useEffect(() => { trackVolumesRef.current = trackVolumes; }, [trackVolumes]);

  // Vox volume (afzonderlijk van track volumes)
  const [voxVolume, setVoxVolume] = useState(0.5);
  const voxVolumeRef = useRef(0.5);
  useEffect(() => { voxVolumeRef.current = voxVolume; }, [voxVolume]);

  // Grid & Quantize State
  const [gridResolution, setGridResolution] = useState(6); // 1/8 by default
  const [magneticInput, setMagneticInput] = useState(false);
  const [autoQuantize, setAutoQuantize] = useState(false); // Q: snap to grid during live recording
  const [inputEnabled, setInputEnabled] = useState(true); // Invoer op tijdlijn aan/uit


  // If activePatternId points to a pattern that no longer exists in the song,
  // reset to the first pattern so the transport bar stays visible. Blijft
  // synchroon — de transportbalk mag geen frame wegvallen.
  useEffect(() => {
    if (song.length > 0 && !song.some(p => p.id === activePatternId)) {
      setActivePatternId(song[0].id);
      setActiveSlot({ patternId: song[0].id, trackId: 'anak', startIndex: 0, endIndex: 0 });
    }
  }, [song]);

  // Persist current working song so it survives page reloads and deploys.
  // Gedebounced: dit serialiseerde de héle compositie bij elke bewerking, wat
  // op een lange song merkbaar tikt tijdens het typen. 400ms na de laatste
  // wijziging is ruim binnen wat je bij een herlaad terugverwacht.
  const persistSongRef = useRef(song);
  persistSongRef.current = song;
  useEffect(() => {
    const id = setTimeout(() => {
      try {
        localStorage.setItem('kendangCurrentSong', JSON.stringify(song));
      } catch { /* quota vol of private mode — niets zinnigs te doen */ }
    }, 400);
    return () => clearTimeout(id);
  }, [song]);

  // Vangnet voor het debounce-venster: sluit je af of ga je naar de achtergrond
  // binnen die 400ms, dan schrijven we alsnog meteen weg. Op iOS is beforeunload
  // onbetrouwbaar, vandaar pagehide + visibilitychange.
  useEffect(() => {
    const flush = () => {
      try {
        localStorage.setItem('kendangCurrentSong', JSON.stringify(persistSongRef.current));
      } catch { /* zie boven */ }
    };
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      flush();
    };
  }, []);
  useEffect(() => {
    if (activePatternId) localStorage.setItem('kendangCurrentPatternId', activePatternId);
  }, [activePatternId]);

  // Loopt de cursor door naar een andere regel, breng die regel dan in beeld.
  useEffect(() => {
    if (!cursorNudge) return;
    document.getElementById(`timeline-${activePatternId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [cursorNudge]);

  // When switching between edit and practice mode, scroll the playhead into view.
  // NIET bij de eerste mount: bij opstart (bv. in performance-modus) zou
  // scrollIntoView het document omhoog scrollen en de header (met play-knop)
  // boven de viewport duwen — pas zichtbaar na een oriëntatiewissel. Alleen
  // scrollen bij een échte wissel van isLocked.
  const modeSwitchDidMount = useRef(false);
  useEffect(() => {
    if (!modeSwitchDidMount.current) { modeSwitchDidMount.current = true; return; }
    const id = setTimeout(() => {
      document.getElementById(`timeline-${activePatternId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 50);
    return () => clearTimeout(id);
  }, [isLocked]);

  // Cloud sync — single source of truth for saved songs is Supabase.
  // localStorage acts as a one-time fallback during migration (phase 6 cleans it up).
  const { user, signOut, setNewPassword } = useAuth();
  const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  useEffect(() => {
    const onUp = () => setIsOnline(true);
    const onDown = () => setIsOnline(false);
    window.addEventListener('online', onUp);
    window.addEventListener('offline', onDown);
    return () => { window.removeEventListener('online', onUp); window.removeEventListener('offline', onDown); };
  }, []);
  const { songs: cloudSongs, loading: cloudSongsLoading, save: cloudSave, remove: cloudRemove } = useSongs();
  const { snippets: cloudSnippets, save: cloudSnippetSave, remove: cloudSnippetRemove } = useSnippets();
  const { templates: dbTemplates, snippetTemplates: dbSnippetTemplates, publishSong: publishTemplate, removeSong: removeTemplate, publishSnippet: publishSnippetTemplate, removeSnippet: removeSnippetTemplate } = useTemplates();
  const isAdmin = user?.email === 'wernerkanhai@mac.com';

  // Snippet library — cloud when signed in, localStorage otherwise
  const [localSavedSnippets, setLocalSavedSnippets] = useState(() => {
    const saved = localStorage.getItem('kendangSnippets');
    return saved ? JSON.parse(saved) : [];
  });
  const savedSnippets = user ? cloudSnippets : localSavedSnippets;
  useEffect(() => {
    if (user) return;
    localStorage.setItem('kendangSnippets', JSON.stringify(localSavedSnippets));
  }, [localSavedSnippets, user]);

  // Saved Songs Library — derived from cloud once available, falls back to localStorage.
  const [localSavedSongs, setLocalSavedSongs] = useState(() => {
    const saved = localStorage.getItem('kendangSavedSongs');
    return saved ? JSON.parse(saved) : [];
  });
  const savedSongs = user ? cloudSongs : localSavedSongs;
  const [currentSongId, setCurrentSongId] = useState(() => localStorage.getItem('kendangCurrentSongId') || null);
  const [songName, setSongName] = useState(() => localStorage.getItem('kendangSongName') || 'Song 1');
  const [songFolder, setSongFolder] = useState(() => localStorage.getItem('kendangSongFolder') || 'Algemeen');
  useEffect(() => {
    if (currentSongId) localStorage.setItem('kendangCurrentSongId', currentSongId);
    else localStorage.removeItem('kendangCurrentSongId');
  }, [currentSongId]);
  useEffect(() => { localStorage.setItem('kendangSongName', songName); }, [songName]);
  useEffect(() => { localStorage.setItem('kendangSongFolder', songFolder); }, [songFolder]);

  // Bij OPENEN (exact één keer per sessie): als er een currentSongId is en de user
  // online is, haal de cloud-versie op en vervang de lokale data.
  //
  // BELANGRIJK: dit mag NIET opnieuw draaien tijdens het bewerken. De vorige versie
  // had dependency [user]; Supabase geeft `user` een nieuwe referentie bij elke
  // token-refresh (periodiek + bij terugkeer naar het tabblad), waardoor dit effect
  // herhaaldelijk draaide en in-geheugen edits overschreef met de geopende cloud-
  // versie ("sprong terug"). Daarom: één-keer-guard + nooit niet-opgeslagen werk
  // overschrijven (isModified-check op resolve-moment).
  const initialCloudSyncDoneRef = useRef(false);
  useEffect(() => {
    if (initialCloudSyncDoneRef.current) return;
    if (!currentSongId || !user || !isOnline) return;
    initialCloudSyncDoneRef.current = true;
    let alive = true;
    loadSongFromCloud(currentSongId)
      .then((cloud) => {
        if (!alive || !cloud) return;
        // Veiligheid: heeft de gebruiker tijdens de fetch al gewijzigd? Niet overschrijven.
        if (autoSaveStateRef.current?.isModified) return;
        // Sanitize: legacy glyph-data wordt hierin naar soundIds gemigreerd.
        const sanitized = Array.isArray(cloud.patterns)
          ? cloud.patterns.map(sanitizePattern)
          : cloud.patterns;
        const cloudJson = JSON.stringify(sanitized);
        const localJson = JSON.stringify(song);
        if (cloudJson !== localJson) {
          setSong(sanitized);
          lastSavedSnapshotRef.current = cloudJson;
        }
        if (cloud.name && cloud.name !== songName) setSongName(cloud.name);
        if (cloud.folder && cloud.folder !== songFolder) setSongFolder(cloud.folder);
        if (cloud.bpm && cloud.bpm !== bpm) {
          setBpm(cloud.bpm);
          if (schedulerRef.current) schedulerRef.current.setBpm(cloud.bpm);
        }
      })
      .catch(() => { /* offline or deleted — keep local */ });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, currentSongId, isOnline]);

  const [showSongLibrary, setShowSongLibrary] = useState(false);
  const [newSongFolderMode, setNewSongFolderMode] = useState(false);
  const [renamingFolder, setRenamingFolder] = useState(null); // folder name being renamed
  const [renameFolderInput, setRenameFolderInput] = useState('');
  const [moveSongTarget, setMoveSongTarget] = useState(null); // { id, name, currentFolder } for move dialog
  const [moveSongFolderInput, setMoveSongFolderInput] = useState('');
  const [renamingSongId, setRenamingSongId] = useState(null);
  const [renameSongInput, setRenameSongInput] = useState('');
  const [exportSelection, setExportSelection] = useState(() => new Set()); // song ids checked for selective export
  const [templateSelection, setTemplateSelection] = useState(() => new Set()); // template ids checked for deletion (admin)
  // Alles in de bibliotheek gaat via dezelfde Verwijder-knop: songs en templates samen.
  const deleteCount = exportSelection.size + templateSelection.size;
  // Tempo-automatisering: staat er überhaupt een tempo-punt in de song, en volgt
  // de song dat verloop of het globale BPM? De knop in de kop leest beide af.
  const hasTempoNodes = song.some(p => (p.tempoTrack || []).length > 0);
  const tempoAutomationOn = song.some(p => (p.tempoTrack || []).length > 0 && p.tempoTrackEnabled !== false);
  const [collapsedFolders, setCollapsedFolders] = useState(() => new Set()); // folder names that are collapsed in the library
  const [librarySort, setLibrarySort] = useState(() => {
    return localStorage.getItem('kendangLibrarySort') || 'name';
  }); // 'name' | 'recent'
  useEffect(() => {
    localStorage.setItem('kendangLibrarySort', librarySort);
  }, [librarySort]);
  const [, setPendingDelete] = useState(null); // { type: 'song'|'folder', key } — highlights the active delete button
  const [overwritePrompt, setOverwritePrompt] = useState(null); // { name, folder, existing, patterns, bpm } — keuze bij dubbele songnaam
  const [snippetOverwritePrompt, setSnippetOverwritePrompt] = useState(null); // { name, folder, existing, data } — keuze bij dubbele snippetnaam
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [changePasswordValue, setChangePasswordValue] = useState('');
  const [changePasswordValue2, setChangePasswordValue2] = useState('');
  const [changePasswordBusy, setChangePasswordBusy] = useState(false);
  const [toast, setToast] = useState(null); // { message, kind: 'info'|'success'|'error' } — auto-dismisses after a short delay
  const toastTimerRef = useRef(null);
  const showToast = (message, kind = 'success', ms = 2200) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ message, kind });
    toastTimerRef.current = setTimeout(() => setToast(null), ms);
  };
  // Momentopname van de laatst opgeslagen of geladen staat. Gebruikt voor de
  // "niet-opgeslagen"-stip én voor de auto-aanmaak verderop.
  //
  // Bij het opstarten gevuld met de song zoals die zojuist uit localStorage is
  // hersteld. Stond dit op null, dan leek elke herstelde song "veranderd" en
  // maakte de auto-aanmaak er bij iedere nieuwe sessie een genummerde kopie van —
  // precies hoe "Tepak Dua Notasi Gilvan-2" en "-3" zijn ontstaan.
  const lastSavedSnapshotRef = useRef(JSON.stringify(song));
  const isModifiedSinceSave = !!currentSongId && lastSavedSnapshotRef.current !== null && JSON.stringify(song) !== lastSavedSnapshotRef.current;
  const toggleFolderCollapsed = (folder) => {
    setCollapsedFolders(prev => {
      const next = new Set(prev);
      if (next.has(folder)) next.delete(folder); else next.add(folder);
      return next;
    });
  };
  const [showToolsMenu, setShowToolsMenu] = useState(false);
  const [showManual, setShowManual] = useState(false);
  // Welkomstmodal — toont de credits bij de eerste opening van de app.
  // Vlag wordt in localStorage gezet zodra de gebruiker hem wegklikt.
  const [showWelcome, setShowWelcome] = useState(() => {
    try { return localStorage.getItem('kendangWelcomeSeen') !== '1'; } catch { return false; }
  });
  const dismissWelcome = () => {
    try { localStorage.setItem('kendangWelcomeSeen', '1'); } catch (_) { /* ignore */ }
    setShowWelcome(false);
  };
  const [showSongMenu, setShowSongMenu] = useState(false);
  const [pdfSettings, setPdfSettings] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('pdfSettings'));
      // Always merge with defaults so new keys (like dotOffset) are always present
      return saved ? { ...DEFAULT_PDF_SETTINGS, ...saved } : { ...DEFAULT_PDF_SETTINGS };
    } catch { return { ...DEFAULT_PDF_SETTINGS }; }
  });
  const [showPdfSettings, setShowPdfSettings] = useState(false);
  // De fijnafstelling (beam- en symboolposities) zit achter een eigen uitklapper
  // en staat standaard dicht: je raakt die getallen zelden aan, en ingeklapt
  // blijft het PDF-paneel klein.
  const [showPdfLayout, setShowPdfLayout] = useState(false);
  const [songSearchQuery, setSongSearchQuery] = useState('');
  const [showSongMap, setShowSongMap] = useState(false);

  // Toggle de compositie-drawer. Vaste positie (volledige hoogte, links); de
  // drawer blijft open tot de gebruiker 'm sluit (geen auto-close meer).
  const handleOpenSongMap = () => setShowSongMap(v => !v);

  // Song pattern drag-to-reorder
  const [dragPatId, setDragPatId] = useState(null);
  const [dragOverPatId, setDragOverPatId] = useState(null);
  const handlePatternDrop = (targetId) => {
    if (!dragPatId || dragPatId === targetId) { setDragPatId(null); setDragOverPatId(null); return; }
    setSong(prev => {
      const from = prev.findIndex(p => p.id === dragPatId);
      const to = prev.findIndex(p => p.id === targetId);
      if (from === -1 || to === -1) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
    setDragPatId(null); setDragOverPatId(null);
  };

  // Floating drum panel — position + size, persisted in localStorage
  const [drumPos, setDrumPos] = useState(() => {
    try { return JSON.parse(localStorage.getItem('drumPos')) || { x: 16, y: 80 }; } catch { return { x: 16, y: 80 }; }
  });
  const [drumSize, setDrumSize] = useState(() => {
    try {
      const s = JSON.parse(localStorage.getItem('drumSize'));
      // Reset legacy fixed height (520) to auto
      if (s?.h === 520) return { w: s.w ?? 300, h: null };
      return s || { w: 300, h: null };
    } catch { return { w: 300, h: null }; }
  });
  const drumPanelRef = useRef(null);
  const [drumCollapsed, setDrumCollapsed] = useState(() => {
    try { return localStorage.getItem('drumCollapsed') === '1'; } catch { return false; }
  });
  useEffect(() => { localStorage.setItem('drumPos', JSON.stringify(drumPos)); }, [drumPos]);
  useEffect(() => { localStorage.setItem('drumSize', JSON.stringify(drumSize)); }, [drumSize]);
  useEffect(() => { localStorage.setItem('drumCollapsed', drumCollapsed ? '1' : '0'); }, [drumCollapsed]);

  const drumInteractRef = useRef(null);
  const startDrumInteract = (type, clientX, clientY) => {
    const currentH = drumSize.h ?? (drumPanelRef.current?.offsetHeight ?? 300);
    drumInteractRef.current = {
      type, startX: clientX, startY: clientY,
      origX: drumPos.x, origY: drumPos.y,
      startW: drumSize.w, startH: currentH,
    };
    const onMove = (ev) => {
      const cx = ev.touches ? ev.touches[0].clientX : ev.clientX;
      const cy = ev.touches ? ev.touches[0].clientY : ev.clientY;
      const d = drumInteractRef.current;
      if (!d) return;
      const dx = cx - d.startX, dy = cy - d.startY;
      if (d.type === 'drag') {
        setDrumPos({
          x: Math.max(0, Math.min(window.innerWidth - d.startW - 4, d.origX + dx)),
          y: Math.max(0, Math.min(window.innerHeight - 44, d.origY + dy)),
        });
      } else {
        setDrumSize({ w: Math.max(180, d.startW + dx), h: Math.max(160, d.startH + dy) });
      }
    };
    const onEnd = () => {
      drumInteractRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onEnd);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onEnd);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
    window.addEventListener('touchmove', onMove, { passive: false });
    window.addEventListener('touchend', onEnd);
  };

  useEffect(() => {
    // Only mirror to localStorage when there is no logged-in user. When the
    // user is signed in the cloud is the source of truth and we leave the
    // legacy localStorage blob untouched until the migration dialog runs.
    if (user) return;
    localStorage.setItem('kendangSavedSongs', JSON.stringify(localSavedSongs));
  }, [localSavedSongs, user]);

  // Import library dialog
  const [pendingImport, setPendingImport] = useState(null); // { songs: [] } wacht op mapkeuze
  const [importFolderName, setImportFolderName] = useState('');

  // The global switch dictating which track we are writing to from the DrumPad
  const [inputMode, setInputMode] = useState('anak'); // 'anak' or 'indung'



  // Ref to track tapping speed without stale closures for smart resolution
  const drumTapRef = useRef({ time: 0, slotIndex: 0, trackId: '' });
  const currentAudioSlotRef = useRef(0); // Werkelijke afspeelslot (gesynchroniseerd met onTick)
  // Output-latency (speaker pipeline) gesampled bij start van afspelen, NIET live per
  // frame — anders verspringt de cursor t.o.v. reeds ingeplande audio zodra het OS de
  // latency halverwege opnieuw rapporteert (Bluetooth/apparaatwissel).
  const latencyOffsetMsRef = useRef(0);

  // Cursor-audio offset: negatief = cursor volgt later (compenseert AirPlay/Bluetooth latency)
  const [cursorOffsetMs, setCursorOffsetMs] = useState(() => {
    return parseInt(localStorage.getItem('kendangCursorOffsetMs') || '0', 10);
  });
  const cursorOffsetMsRef = useRef(cursorOffsetMs);
  useEffect(() => {
    cursorOffsetMsRef.current = cursorOffsetMs;
    localStorage.setItem('kendangCursorOffsetMs', String(cursorOffsetMs));
  }, [cursorOffsetMs]);

  // ── SAVE FLOWS — three explicit actions ──────────────────────────────────
  // saveCurrent: overwrite the currently loaded song (Update). No-ops if there
  //   is no loaded song; the UI hides the button in that case.
  // saveAsNew: create a new song row with the current name + folder. Used when
  //   nothing is loaded yet, or when the user explicitly wants a fresh entry.
  // saveAsCopy: duplicate the current state into a new row, appending '(kopie)'
  //   to the title so it's findable in the library.

  const _persist = async (payload, { silent = false } = {}) => {
    let result;
    let cloudOk = false;
    if (user) {
      try {
        result = await cloudSave(payload);
        cloudOk = !!result;
      } catch (err) {
        // Autosave is stil (geen alert-spam); handmatig opslaan meldt de fout wel.
        console.error('Cloud save failed:', err);
        if (!silent) alert(t('cloudSaveFailed'));
      }
    }
    if (!result) {
      // Fallback: legacy localStorage path
      const entry = {
        id: payload.id || Date.now().toString(),
        name: payload.name,
        folder: payload.folder,
        date: new Date().toLocaleDateString('nl-NL'),
        patterns: payload.patterns,
      };
      if (payload.id) {
        setLocalSavedSongs(prev => prev.map(s => s.id === payload.id ? entry : s));
      } else {
        setLocalSavedSongs(prev => [...prev, entry]);
      }
      result = entry;
    }
    // Reset de "niet-opgeslagen"-stip ALLEEN als het werk ook echt duurzaam is
    // opgeslagen: cloud-save geslaagd, of (uitgelogd) localStorage als hoofdopslag.
    // Zo blijft de stip eerlijk staan als een cloud-save (bv. offline) mislukt.
    if (cloudOk || !user) {
      lastSavedSnapshotRef.current = JSON.stringify(payload.patterns);
    }
    return result;
  };

  const handleUpdateSong = async () => {
    if (isLocked) { showToast(t('practiceExitToSave')); return; }
    if (!currentSongId) return;
    const fresh = await _persist({
      id: currentSongId,
      name: songName.trim() || 'Naamloos',
      folder: songFolder.trim() || 'Algemeen',
      bpm,
      patterns: JSON.parse(JSON.stringify(song)),
    });
    if (fresh) {
      setCurrentSongId(fresh.id);
      showToast(t('savedToast'));
    }
  };

  // Maak een unieke songnaam binnen dezelfde map: "naam", anders "naam-2", "naam-3", …
  const makeUniqueSongName = (base, folder) => {
    const taken = new Set(
      savedSongs.filter(s => (s.folder || 'Algemeen') === folder).map(s => s.name)
    );
    if (!taken.has(base)) return base;
    let n = 2;
    while (taken.has(`${base}-${n}`)) n++;
    return `${base}-${n}`;
  };

  // Maak een unieke snippetnaam binnen dezelfde map (zelfde stijl als songs).
  const makeUniqueSnippetName = (base, folder) => {
    const taken = new Set(
      savedSnippets.filter(s => (s.folder || 'Algemeen') === folder).map(s => s.name)
    );
    if (!taken.has(base)) return base;
    let n = 2;
    while (taken.has(`${base}-${n}`)) n++;
    return `${base}-${n}`;
  };

  const handleSaveAsNew = async () => {
    if (isLocked) { showToast(t('practiceExitToSave')); return; }
    const name = songName.trim() || 'Naamloos';
    const folder = songFolder.trim() || 'Algemeen';
    const existing = savedSongs.find(s => s.name === name && (s.folder || 'Algemeen') === folder);
    if (existing) {
      // Naam bestaat al in deze map → laat de gebruiker kiezen: overschrijven of nummeren.
      setOverwritePrompt({ name, folder, existing, patterns: JSON.parse(JSON.stringify(song)), bpm });
      return;
    }
    const fresh = await _persist({ id: null, name, folder, bpm, patterns: JSON.parse(JSON.stringify(song)) });
    if (fresh) {
      setCurrentSongId(fresh.id);
      showToast(t('newSongSavedToast'));
    }
  };

  // Keuze uit het dubbele-naam-dialoog: bestaande song overschrijven.
  const confirmOverwriteSave = async () => {
    const p = overwritePrompt;
    if (!p) return;
    setOverwritePrompt(null);
    const fresh = await _persist({ id: p.existing.id, name: p.name, folder: p.folder, bpm: p.bpm, patterns: p.patterns });
    if (fresh) {
      setCurrentSongId(fresh.id);
      setSongName(p.name);
      setSongFolder(p.folder);
      showToast(t('overwrittenToast')(p.name));
    }
  };

  // Keuze uit het dubbele-naam-dialoog: als genummerde naam opslaan (niets overschrijven).
  const confirmNumberedSave = async () => {
    const p = overwritePrompt;
    if (!p) return;
    setOverwritePrompt(null);
    const uniqueName = makeUniqueSongName(p.name, p.folder);
    const fresh = await _persist({ id: null, name: uniqueName, folder: p.folder, bpm: p.bpm, patterns: p.patterns });
    if (fresh) {
      setCurrentSongId(fresh.id);
      setSongName(uniqueName);
      showToast(t('savedAsToast')(uniqueName));
    }
  };

  // ── Auto-save ────────────────────────────────────────────────────────────
  // When a cloud song is loaded and the user makes changes:
  //   1. Debounce 2 seconds after the last edit and silently save.
  //   2. Also flush the latest state when the tab is hidden or the page is
  //      about to unload, so a refresh or app-switch never loses work.
  // Auto-save is silent (no toast spam). If it fails the unsaved-changes dot
  // stays visible so the user knows.
  const autoSaveStateRef = useRef({ song, songName, songFolder, bpm, currentSongId, isModified: false, user: null, isLocked: true });
  useEffect(() => {
    autoSaveStateRef.current = { song, songName, songFolder, bpm, currentSongId, isModified: isModifiedSinceSave, user, isLocked };
  }, [song, songName, songFolder, bpm, currentSongId, isModifiedSinceSave, user, isLocked]);

  const flushAutoSave = useCallback(() => {
    const s = autoSaveStateRef.current;
    // Geen auto-save in practice mode — tijdelijke oefen-aanpassingen (bv. tempo-toggle)
    // mogen de opgeslagen song niet overschrijven.
    if (s.isLocked) return;
    if (!s.user || !s.currentSongId || !s.isModified) return;
    _persist({
      id: s.currentSongId,
      name: (s.songName || '').trim() || 'Naamloos',
      folder: (s.songFolder || '').trim() || 'Algemeen',
      bpm: s.bpm,
      patterns: JSON.parse(JSON.stringify(s.song)),
    }, { silent: true }).catch(err => console.warn('Auto-save failed (will retry):', err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Debounced auto-save: 2s na de laatste wijziging.
  // We blokkeren NIET hard op navigator.onLine (dat is op iOS/PWA onbetrouwbaar
  // en kan ten onrechte 'false' zijn, waardoor de autosave nooit draait en de
  // 'niet-opgeslagen'-stip blijft staan). We proberen gewoon een cloud-save; die
  // slaagt zodra je echt verbonden bent. isOnline blijft wél in de deps zodat het
  // effect bij herverbinden opnieuw draait en de save alsnog lukt.
  useEffect(() => {
    if (!user || !currentSongId || !isModifiedSinceSave) return;
    const id = setTimeout(flushAutoSave, 2000);
    return () => clearTimeout(id);
  }, [song, currentSongId, isOnline, user, isModifiedSinceSave, flushAutoSave]);

  // Flush on tab hide / page unload
  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'hidden') flushAutoSave(); };
    const onPageHide = () => flushAutoSave();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
    };
  }, [flushAutoSave]);

  // Bescherm NIEUWE songs: een nog niet opgeslagen song (geen currentSongId) met echte
  // noten wordt 2s na de laatste wijziging één keer automatisch in de cloud aangemaakt.
  // Daarna neemt de gewone autosave het over. Niet in practice mode / offline / uitgelogd;
  // lege doodles worden niet aangemaakt. De in-flight-guard voorkomt dubbele aanmaak.
  const autoCreatingRef = useRef(false);
  useEffect(() => {
    if (currentSongId || !user || !isOnline || isLocked) return;
    if (autoCreatingRef.current || !songHasContent(song)) return;
    // Alleen aanmaken als er in déze sessie iets veranderd is. Zonder deze test
    // sloeg een song die enkel uit localStorage was hersteld — of een zojuist
    // geopende template — zichzelf bij elke sessie opnieuw op als genummerde
    // kopie. isModifiedSinceSave kan hier niet gebruikt worden: die eist zelf een
    // currentSongId, en dat is juist wat hier ontbreekt.
    if (JSON.stringify(song) === lastSavedSnapshotRef.current) return;
    // Wacht tot de bibliotheek geladen is, anders kijkt makeUniqueSongName in een
    // lege lijst en krijgt de kopie dezelfde naam als het origineel in plaats van
    // een nummer.
    if (cloudSongsLoading) return;
    const id = setTimeout(() => {
      const s = autoSaveStateRef.current;
      // Dubbelcheck op flush-moment: niets aanmaken als er inmiddels al een id is.
      if (autoCreatingRef.current || s.currentSongId || s.isLocked || !s.user) return;
      if (!songHasContent(s.song)) return;
      if (JSON.stringify(s.song) === lastSavedSnapshotRef.current) return;
      autoCreatingRef.current = true;
      const folder = (s.songFolder || '').trim() || 'Algemeen';
      const name = makeUniqueSongName((s.songName || '').trim() || 'Song 1', folder);
      _persist({ id: null, name, folder, bpm: s.bpm, patterns: JSON.parse(JSON.stringify(s.song)) })
        .then((fresh) => { if (fresh) { setCurrentSongId(fresh.id); setSongName(name); } })
        .catch((err) => console.warn('Auto-create nieuwe song mislukt (lokaal bewaard):', err))
        .finally(() => { autoCreatingRef.current = false; });
    }, 2000);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song, currentSongId, user, isOnline, isLocked, cloudSongsLoading]);

  // Rename a saved song. Reuses _persist so cloud + localStorage stay aligned.
  const handleRenameSong = async (song, newName) => {
    const trimmed = (newName || '').trim();
    if (!trimmed || trimmed === song.name) { setRenamingSongId(null); return; }
    const fresh = await _persist({
      id: song.id,
      name: trimmed,
      folder: song.folder || 'Algemeen',
      bpm: song.bpm ?? bpm,
      patterns: song.patterns ?? [],
    });
    if (fresh && song.id === currentSongId) setSongName(trimmed);
    setRenamingSongId(null);
    setRenameSongInput('');
    if (fresh) showToast(t('renamedToast')(trimmed));
  };

  // Move a saved song to a different folder. Reuses _persist so the cloud
  // path stays in one place.
  const handleMoveSongToFolder = async (song, targetFolder) => {
    const folder = (targetFolder || '').trim() || 'Algemeen';
    if ((song.folder || 'Algemeen') === folder) { setMoveSongTarget(null); return; }
    const fresh = await _persist({
      id: song.id,
      name: song.name,
      folder,
      bpm: song.bpm ?? bpm,
      patterns: song.patterns ?? [],
    });
    if (fresh && song.id === currentSongId) setSongFolder(folder);
    setMoveSongTarget(null);
    setMoveSongFolderInput('');
    if (fresh) showToast(t('movedToast')(folder));
  };

  const handleNewSong = () => {
    if (isLocked) { showToast(t('practiceExitToNew')); return; }
    const newSongName = `Song ${savedSongs.length + 2}`;
    const fresh = createEmptyPattern(t('defaultSectionName'));
    setSong([fresh]);
    lastSavedSnapshotRef.current = null;
    setActivePatternId(fresh.id);
    setActiveSlot({ patternId: fresh.id, trackId: 'anak', startIndex: 0, endIndex: 0 });
    setUndoStack([]);
    setRedoStack([]);
    setCurrentSongId(null);
    setSongName(newSongName);
  };

  const handleLoadSong = (savedId) => {
    const toLoad = savedSongs.find(s => s.id === savedId);
    if (!toLoad) return;
    setSong(toLoad.patterns);
    lastSavedSnapshotRef.current = JSON.stringify(toLoad.patterns);
    setActivePatternId(toLoad.patterns[0].id);
    setActiveSlot({ patternId: toLoad.patterns[0].id, trackId: 'anak', startIndex: 0, endIndex: 0 });
    setUndoStack([]);
    setRedoStack([]);
    setCurrentSongId(toLoad.id);
    setSongName(toLoad.name);
    setSongFolder(toLoad.folder || 'Algemeen');
    setShowSongLibrary(false);
    setExportSelection(new Set()); setTemplateSelection(new Set());
  };


  const handleRenameFolder = async (oldName, newName) => {
    const trimmed = newName.trim();
    if (!trimmed || trimmed === oldName) { setRenamingFolder(null); return; }
    if (user) {
      // Cloud path: re-save every song in this folder with the new folder name.
      const inFolder = savedSongs.filter(s => (s.folder || 'Algemeen') === oldName);
      for (const s of inFolder) {
        try {
          await _persist({
            id: s.id,
            name: s.name,
            folder: trimmed,
            bpm: s.bpm ?? bpm,
            patterns: s.patterns ?? [],
          });
        } catch (err) { console.error('Folder rename failed for', s.name, err); }
      }
    } else {
      setLocalSavedSongs(prev => prev.map(s => s.folder === oldName ? { ...s, folder: trimmed } : s));
    }
    if (songFolder === oldName) setSongFolder(trimmed);
    setRenamingFolder(null);
  };

  const handleExportSong = (s) => {
    const encoded = encodeData(s);
    const blob = new Blob([encoded], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${s.name.replace(/[^a-z0-9]/gi, '_')}.kendang`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDeleteSelection = async () => {
    const picked = savedSongs.filter(s => exportSelection.has(s.id));
    const pickedTemplates = dbTemplates.filter(tpl => templateSelection.has(tpl.id));
    if (picked.length + pickedTemplates.length === 0) return;
    setPendingDelete({ type: 'bulk', key: 'selection' });
    await new Promise(r => setTimeout(r, 50));
    const ok = window.confirm(t('confirmDeleteSelection')(picked.length + pickedTemplates.length));
    setPendingDelete(null);
    if (!ok) return;
    let removed = 0;
    if (user) {
      for (const s of picked) {
        try { await cloudRemove(s.id); removed++; }
        catch (err) { console.error('Bulk delete failed for', s.name, err); }
      }
    } else {
      const ids = new Set(picked.map(s => s.id));
      setLocalSavedSongs(prev => prev.filter(s => !ids.has(s.id)));
      removed = picked.length;
    }
    for (const tpl of pickedTemplates) {
      try { await removeTemplate(tpl.id); removed++; }
      catch (err) { console.error('Template delete failed for', tpl.name, err); }
    }
    if (picked.some(s => s.id === currentSongId)) setCurrentSongId(null);
    setExportSelection(new Set());
    setTemplateSelection(new Set());
    showToast(t('selectionDeletedToast')(removed));
  };

  const handleExportSelection = () => {
    const picked = savedSongs.filter(s => exportSelection.has(s.id));
    if (picked.length === 0) return;
    const encoded = encodeData(picked);
    const blob = new Blob([encoded], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    // Komt alles uit dezelfde map, dan noemen we het bestand naar die map. Degene
    // die het krijgt ziet zo meteen wat erin zit, en de importdialoog kan de
    // mapnaam eruit overnemen.
    const folders = new Set(picked.map(s => (s.folder || 'Algemeen')));
    const naam = folders.size === 1
      ? [...folders][0].replace(/[^\p{L}\p{N} _-]/gu, '').trim().replace(/\s+/g, '-') || 'map'
      : `selectie-${picked.length}`;
    a.download = `kendang-${naam}-${new Date().toISOString().slice(0, 10)}.kendang-lib`;
    a.click();
    URL.revokeObjectURL(url);
    setExportSelection(new Set()); setTemplateSelection(new Set());
  };

  // De eerste keer dat de bibliotheek opengaat, klappen we alle mappen dicht —
  // anders kijk je meteen tegen elke song aan. De twee hoofdmappen (Templates en
  // Mijn songs) blijven open, zodat je in één blik ziet welke mappen er zijn.
  // Wacht met instellen tot er iets geladen is; uit de cloud komen songs later
  // binnen dan het venster opengaat.
  const libraryCollapseInitRef = useRef(false);
  useEffect(() => {
    if (!showSongLibrary || libraryCollapseInitRef.current) return;
    if (savedSongs.length === 0 && dbTemplates.length === 0) return;
    libraryCollapseInitRef.current = true;
    const dicht = new Set(savedSongs.map(s => s.folder || 'Algemeen'));
    for (const tpl of dbTemplates) dicht.add(`__TEMPLATES__/${tpl.category || 'Algemeen'}`);
    setCollapsedFolders(prev => new Set([...prev, ...dicht]));
  }, [showSongLibrary, savedSongs, dbTemplates]);

  // Escape in de bibliotheek: eerst de selectie leeg, pas daarna het venster dicht.
  useEffect(() => {
    if (!showSongLibrary) return;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (deleteCount > 0) { setExportSelection(new Set()); setTemplateSelection(new Set()); }
      else setShowSongLibrary(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showSongLibrary, deleteCount]);


  // Klik-selectie in de bibliotheek. De eerste klik kiest één regel; zolang er iets
  // gekozen is voegt elke volgende klik toe of haalt weg. Shift+klik pakt een reeks.
  // Zo blijft de lijst in rust leeg — geen vaste hokjes meer achter elke naam.
  const lastPickedSongRef = useRef(null);
  const pickSong = (id, e, visibleIds) => {
    const extend = deleteCount > 0;
    const anchor = lastPickedSongRef.current;
    setExportSelection(prev => {
      if (e?.shiftKey && anchor && visibleIds) {
        const a = visibleIds.indexOf(anchor);
        const b = visibleIds.indexOf(id);
        if (a !== -1 && b !== -1) {
          const next = new Set(prev);
          for (let i = Math.min(a, b); i <= Math.max(a, b); i++) next.add(visibleIds[i]);
          return next;
        }
      }
      if (!extend) return new Set([id]);
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
    lastPickedSongRef.current = id;
  };
  const pickFolder = (songsInFolder) => {
    const ids = songsInFolder.map(s => s.id);
    if (ids.length === 0) return;
    const extend = deleteCount > 0;
    const allPicked = ids.every(id => exportSelection.has(id));
    setExportSelection(prev => {
      if (!extend) return new Set(ids);
      const next = new Set(prev);
      if (allPicked) ids.forEach(id => next.delete(id)); else ids.forEach(id => next.add(id));
      return next;
    });
    lastPickedSongRef.current = ids[ids.length - 1];
  };
  const pickTemplate = (id) => {
    const extend = deleteCount > 0;
    setTemplateSelection(prev => {
      if (!extend) return new Set([id]);
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleTemplateGroup = (templates) => {
    setTemplateSelection(prev => {
      const next = new Set(prev);
      const allChecked = templates.every(tpl => next.has(tpl.id));
      if (allChecked) {
        for (const tpl of templates) next.delete(tpl.id);
      } else {
        for (const tpl of templates) next.add(tpl.id);
      }
      return next;
    });
  };

  // Single import flow: accepts both .kendang (one song) and .kendang-lib
  // (array of songs). For single songs we re-use handleImportSong directly.
  // For arrays we open the folder-picker dialog.
  const handleImport = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        const imported = decodeData(ev.target.result);
        // Een song is geldig als elke pattern de kern-tracks (anak/indung) als
        // array bevat — anders crasht de sequencer later. sanitizePattern coerced
        // wél bestaande array-tracks, maar niet ontbrekende/niet-array tracks.
        const isValidSong = (s) => s && s.name && Array.isArray(s.patterns) && s.patterns.length > 0
          && s.patterns.every(p => p && Array.isArray(p.anak) && Array.isArray(p.indung));
        if (Array.isArray(imported)) {
          const valid = imported
            .filter(isValidSong)
            .map(s => ({ ...s, patterns: s.patterns.map(sanitizePattern) }));
          if (valid.length === 0) throw new Error(t('invalidSongsInFile'));
          // Het veld laten we leeg, zodat de mappen uit het bestand bewaard blijven —
          // dat is wat het label belooft. Zat alles in één map, dan vullen we die naam
          // alvast in; dat verandert niets aan de uitkomst maar laat wel zien waar het
          // heen gaat, en je kunt hem dan makkelijk overschrijven.
          const folders = new Set(valid.map(s => s.folder || 'Algemeen'));
          setImportFolderName(folders.size === 1 ? [...folders][0] : '');
          setPendingImport({ songs: valid });
        } else if (isValidSong(imported)) {
          // Reuse the song-import path by faking the file event shape
          // (handleImportSong reads the file again from e.target.files[0],
          // so we just call its inner logic inline).
          (async () => {
            const valid = [{ ...imported, patterns: imported.patterns.map(sanitizePattern) }];
            if (user) {
              let ok = 0;
              for (const s of valid) {
                try {
                  await cloudSave({ id: null, name: s.name, folder: s.folder || 'Algemeen', bpm: s.bpm ?? 100, patterns: s.patterns });
                  ok++;
                } catch (err) { console.error('Import failed for', s.name, err); }
              }
              alert(t('importedSongs')(ok));
            } else {
              setLocalSavedSongs(prev => [...prev, ...valid.map(s => ({ ...s, id: s.id || Date.now().toString() + Math.random() }))]);
              alert(t('importedSongs')(valid.length));
            }
          })();
        } else {
          throw new Error('Unrecognised file');
        }
      } catch {
        alert(t('invalidFile') || t('invalidLibrary'));
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const confirmImportLibrary = async (folderOverride) => {
    if (!pendingImport) return;
    const songs = pendingImport.songs;
    if (user) {
      let ok = 0;
      for (const s of songs) {
        try {
          await cloudSave({
            id: null,
            name: s.name,
            folder: folderOverride || s.folder || 'Algemeen',
            bpm: s.bpm ?? 100,
            patterns: s.patterns ?? [],
          });
          ok++;
        } catch (err) { console.error('Library import failed for', s.name, err); }
      }
      alert(t('importedSongs')(ok));
    } else {
      setLocalSavedSongs(prev => {
        const existingIds = new Set(prev.map(s => s.id));
        const nieuwen = songs.map(s => ({
          ...s,
          id: existingIds.has(s.id) ? Date.now().toString() + Math.random() : s.id,
          folder: folderOverride || s.folder || 'Algemeen',
        }));
        return [...prev, ...nieuwen];
      });
    }
    setPendingImport(null);
    setImportFolderName('');
  };

  // Load a template (from Supabase) into the editor as a brand-new editable
  // song. The original template stays untouched in the cloud.
  const handleUseTemplate = (template, targetName, targetFolder) => {
    const name = (targetName || template.name || 'Naamloos').trim();
    const folder = (targetFolder || 'Algemeen').trim() || 'Algemeen';
    const patternsCopy = JSON.parse(JSON.stringify(template.patterns ?? [])).map(p => ({
      ...p,
      id: p.id || crypto.randomUUID(),
    }));
    // Laad de template alleen in de editor — NIET automatisch opslaan. Zo ontstaan er
    // geen kopieën bij het openen (bv. in practice mode). De song is een nieuwe,
    // nog niet-opgeslagen song; de gebruiker bewaart 'm pas bewust via "Opslaan als
    // nieuw" in het 🎵-menu.
    setSong(patternsCopy);
    lastSavedSnapshotRef.current = JSON.stringify(patternsCopy);
    setActivePatternId(patternsCopy[0]?.id);
    setActiveSlot({ patternId: patternsCopy[0]?.id, trackId: 'anak', startIndex: 0, endIndex: 0 });
    setUndoStack([]);
    setRedoStack([]);
    setCurrentSongId(null);
    setSongName(name);
    setSongFolder(folder);
  };

  // Ref to last added song block for auto-scroll
  const lastAddedBlockRef = useRef(null);

  const addSongBlock = () => {
    setUndoStack(prev => [...prev.slice(-49), song]);
    setRedoStack([]);
    const newBlock = createEmptyPattern(`Regel ${song.length + 1}`);
    setSong(prev => [...prev, newBlock]);
    setActivePatternId(newBlock.id);
    setActiveSlot({ patternId: newBlock.id, trackId: 'anak', startIndex: 0, endIndex: 0 });
    lastAddedBlockRef.current = newBlock.id;
  };

  const insertSongBlockAfter = (afterId) => {
    setUndoStack(prev => [...prev.slice(-49), song]);
    setRedoStack([]);
    const newBlock = createEmptyPattern(`Regel ${song.length + 1}`);
    setSong(prev => {
      const idx = prev.findIndex(p => p.id === afterId);
      const next = [...prev];
      next.splice(idx + 1, 0, newBlock);
      return next;
    });
    setActivePatternId(newBlock.id);
    setActiveSlot({ patternId: newBlock.id, trackId: 'anak', startIndex: 0, endIndex: 0 });
    lastAddedBlockRef.current = newBlock.id;
  };

  const duplicateSongBlock = (patternId) => {
    setUndoStack(prev => [...prev.slice(-49), song]);
    setRedoStack([]);
    const src = song.find(p => p.id === patternId);
    if (!src) return;
    const newId = Date.now().toString();
    const newBlock = { ...src, id: newId, name: src.name + ' (kopie)' };
    setSong(prev => {
      const idx = prev.findIndex(p => p.id === patternId);
      const next = [...prev];
      next.splice(idx + 1, 0, newBlock);
      return next;
    });
    setActivePatternId(newId);
    setActiveSlot({ patternId: newId, trackId: 'anak', startIndex: 0, endIndex: 0 });
    lastAddedBlockRef.current = newId;
  };

  const movePatternUp = (patternId) => {
    setSong(prev => {
      const idx = prev.findIndex(p => p.id === patternId);
      if (idx <= 0) return prev;
      const next = [...prev];
      [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
      return next;
    });
  };

  const movePatternDown = (patternId) => {
    setSong(prev => {
      const idx = prev.findIndex(p => p.id === patternId);
      if (idx >= prev.length - 1) return prev;
      const next = [...prev];
      [next[idx + 1], next[idx]] = [next[idx], next[idx + 1]];
      return next;
    });
  };

  const handleDeleteSongBlock = (patternId) => {
    setSong(prev => {
      if (prev.length <= 1) return prev; // keep at least one section
      const next = prev.filter(p => p.id !== patternId);
      if (activePatternId === patternId) setActivePatternId(next[0]?.id ?? null);
      return next;
    });
  };

  // Auto-scroll to newly added block
  useEffect(() => {
    if (lastAddedBlockRef.current) {
      const el = document.getElementById(`block-${lastAddedBlockRef.current}`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      lastAddedBlockRef.current = null;
    }
  }, [song]);

  const updatePattern = (id, updatedPattern) => {
    // Basic history management for pattern updates (Clear, Paste, Typing)
    setUndoStack(prev => [...prev.slice(-49), song]);
    setRedoStack([]);

    setSong(song.map(p => p.id === id ? updatedPattern : p));
  };

  const snapSelectionToGrid = () => {
    if (!activeSlot) return;
    const { patternId, trackId } = activeSlot;
    const start = Math.min(activeSlot.startIndex, activeSlot.endIndex ?? activeSlot.startIndex);
    const end   = Math.max(activeSlot.startIndex, activeSlot.endIndex ?? activeSlot.startIndex);

    const pattern = song.find(p => p.id === patternId);
    if (!pattern) return;

    const track = pattern[trackId].map(s => ({ ...s }));

    // Verzamel alle noten in de selectie die niet op het grid staan (incl. accent)
    const notes = [];
    for (let i = start; i <= end; i++) {
      const slot = track[i];
      if (!slot) continue;
      if (slot.top    && slot.top    !== '') notes.push({ from: i, hand: 'top',    symbol: slot.top,    accent: slot.accentTop    === true });
      if (slot.bottom && slot.bottom !== '') notes.push({ from: i, hand: 'bottom', symbol: slot.bottom, accent: slot.accentBottom === true });
    }
    if (notes.every(n => n.from % gridResolution === 0)) return; // al op grid

    // Wis originele posities in selectie (incl. accents)
    for (let i = start; i <= end; i++) {
      track[i] = { ...track[i], top: '', bottom: '', accentTop: false, accentBottom: false };
    }

    // Zet noten op dichtstbijzijnde gridpunt + auto-fill één voorgaand ruspunt
    for (const note of notes) {
      const snapped  = Math.round(note.from / gridResolution) * gridResolution;
      const clamped  = Math.max(0, Math.min(track.length - 1, snapped));
      const accentKey = note.hand === 'top' ? 'accentTop' : 'accentBottom';
      track[clamped] = { ...track[clamped], [note.hand]: note.symbol, [accentKey]: note.accent };
      // Auto-fill: place rest at the single preceding grid position if empty
      const prevPos = Math.floor((clamped - 1) / gridResolution) * gridResolution;
      if (prevPos >= 0 && prevPos < clamped) {
        const prevSlot = track[prevPos];
        if (!prevSlot[note.hand]) {
          track[prevPos] = { ...prevSlot, [note.hand]: SYMBOL_REST };
        }
      }
    }

    updatePattern(patternId, { ...pattern, [trackId]: track });
  };

  const insertMeasure = (patternId, atSlotIndex) => {
    setUndoStack(prev => [...prev.slice(-49), song]);
    setRedoStack([]);

    setSong(prevSong => {
      const pIdx = prevSong.findIndex(p => p.id === patternId);
      if (pIdx === -1) return prevSong;

      const measureStart = Math.floor(atSlotIndex / 48) * 48;
      const newPattern = JSON.parse(JSON.stringify(prevSong[pIdx]));
      
      const emptyAnak = generateEmptySlots(48);
      const emptyIndung = generateEmptySlots(48);
      
      // Insert new blank measure right at the cursor's measure start
      newPattern.anak.splice(measureStart, 0, ...emptyAnak);
      newPattern.indung.splice(measureStart, 0, ...emptyIndung);
      
      const nextSong = [...prevSong];
      nextSong[pIdx] = newPattern;
      return nextSong;
    });
  };

  const deleteMeasure = (patternId, atSlotIndex) => {
    setUndoStack(prev => [...prev.slice(-49), song]);
    setRedoStack([]);
    
    let newLength = 0;

    setSong(prevSong => {
      const pIdx = prevSong.findIndex(p => p.id === patternId);
      if (pIdx === -1) return prevSong;
      
      const measureStart = Math.floor(atSlotIndex / 48) * 48;
      const newPattern = JSON.parse(JSON.stringify(prevSong[pIdx]));
      
      if (newPattern.anak.length <= 48) return prevSong; // don't delete last measure
      
      newPattern.anak.splice(measureStart, 48);
      newPattern.indung.splice(measureStart, 48);
      
      newLength = newPattern.anak.length;
      
      const nextSong = [...prevSong];
      nextSong[pIdx] = newPattern;
      return nextSong;
    });
    
    // Auto-adjust the playhead / cursor if we deleted the measure it was standing on
    setTimeout(() => {
        if (newLength > 0) {
           setActiveSlot(prev => {
              if (!prev || prev.patternId !== patternId) return prev;
              let newStart = prev.startIndex;
              const measureStart = Math.floor(atSlotIndex / 48) * 48;
              if (newStart >= measureStart + 48) newStart -= 48;
              else if (newStart >= measureStart) newStart = measureStart;
              
              if (newStart >= newLength) newStart = newLength - 12; // fallback to start of last beat
              if (newStart < 0) newStart = 0;
              
              return { ...prev, startIndex: newStart, endIndex: newStart };
           });
        }
    }, 0);
  };

  const deleteMeasuresFromEnd = (patternId, count) => {
    setUndoStack(prev => [...prev.slice(-49), song]);
    setRedoStack([]);

    let newLength = 0;

    setSong(prevSong => {
      const pIdx = prevSong.findIndex(p => p.id === patternId);
      if (pIdx === -1) return prevSong;

      const p = prevSong[pIdx];
      const slotsToRemove = count * 48;
      const clampedLength = Math.max(48, p.anak.length - slotsToRemove);
      if (clampedLength === p.anak.length) return prevSong;

      const newPattern = JSON.parse(JSON.stringify(p));
      newPattern.anak   = newPattern.anak.slice(0, clampedLength);
      newPattern.indung = newPattern.indung.slice(0, clampedLength);
      if (newPattern.gong) newPattern.gong = newPattern.gong.filter(g => g < clampedLength);

      newLength = clampedLength;
      const nextSong = [...prevSong];
      nextSong[pIdx] = newPattern;
      return nextSong;
    });

    setTimeout(() => {
      if (newLength > 0) {
        setActiveSlot(prev => {
          if (!prev || prev.patternId !== patternId) return prev;
          const clamped = Math.min(prev.startIndex, newLength - 1);
          return { ...prev, startIndex: clamped, endIndex: clamped };
        });
      }
    }, 0);
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const previousState = undoStack[undoStack.length - 1];
    setRedoStack(prev => [...prev, song]); // Save current state to redo
    setSong(previousState);
    setUndoStack(prev => prev.slice(0, -1)); // Remove the popped state
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const nextState = redoStack[redoStack.length - 1];
    setUndoStack(prev => [...prev.slice(-49), song]); // Save current state to undo
    setSong(nextState);
    setRedoStack(prev => prev.slice(0, -1)); // Remove the popped state
  };

  // Initialize Web Audio Scheduler + SamplePlayer
  useEffect(() => {
    const sampler = new SamplePlayer();
    samplerRef.current = sampler;
    sampler.updateSettings(soundSettingsRef.current);
    sampler.setSampleSet(sampleSetRef.current);
    // Maak de gedeelde AudioContext direct aan (voor sampler én scheduler)
    const sharedCtx = sampler.getContext();

    // Default instrument pack laden. Notation en voice worden door eigen
    // effecten (op notationPackId / voicePackId) afgehandeld.
    (async () => {
      try {
        const ip = await packRegistry.load('sunda-kendang');
        sampler.setInstrumentPack(ip);
        setInstrumentPack(ip);
        await sampler.loadAll();
      } catch (e) {
        errorLog.error('App', 'pack load failed', e?.message || String(e));
        sampler.markKitReady(); // niet blijven wachten op iets dat niet komt
      }
    })();
    let mounted = true;
    sampler.waitForKit().then(() => { if (mounted) setSoundsLoading(false); });

    // Helper: map global slot → { pattern, localSlot }
    const resolveSlot = (globalSlot) => {
      const currentSong = songRef.current;
      if (!currentSong) return null;
      let remaining = globalSlot;
      for (const p of currentSong) {
        if (remaining < p.anak.length) return { tickPattern: p, localSlot: remaining };
        remaining -= p.anak.length;
      }
      return null;
    };

    schedulerRef.current = new AudioScheduler(
      // onTick — slot tracking voor opname
      (globalSlot) => { currentAudioSlotRef.current = globalSlot; },
      // onPrecount
      (count) => {
        if (count === 0) {
          if (schedulerRef.current?.isRecording) setIsRecording(true);
          setIsPlaying(true);
        }
      },
      // onScheduleAudio — samples schedulen op exact audio-tijdstip (100ms vooruit)
      (globalSlot, audioTime) => {
        const resolved = resolveSlot(globalSlot);
        if (!resolved) return;
        const { tickPattern, localSlot } = resolved;
        // Tracks komen uit de actieve InstrumentPack; fallback naar de Sundanese
        // anak/indung als de pack nog niet geladen is bij eerste tick.
        const activeTracks = instrumentPackRef.current?.tracks?.map(t => t.id) ?? ['anak', 'indung'];
        for (const track of activeTracks) {
          if (mutedTrackRef.current === track) continue;
          const slot = tickPattern[track]?.[localSlot];
          if (slot) {
            const tvol = (trackVolumesRef.current[track] ?? 1.0) * (sampleSetRef.current === 'vox' ? voxVolumeRef.current : 1.0);
            sampler.playSlot(slot.top, slot.bottom, track, audioTime, tvol, slot.accentTop === true, slot.accentBottom === true);
          }
        }
        if ((tickPattern.gong || []).includes(localSlot)) sampler.playGong(audioTime);
      }
    );
    // Koppel direct — geen race condition met .then()
    schedulerRef.current.setAudioContext(sharedCtx);
    schedulerRef.current.setDestinationGetter(() => samplerRef.current?.getMasterDestination());
    schedulerRef.current.setBpm(bpm);

    // Safari/iOS vereist dat het eerste audio-node synchroon binnen de gesture handler wordt gestart.
    // resume().then(...) is niet voldoende — start de silent buffer VOOR de await/then.
    const unlockAudio = () => {
      const ctx = samplerRef.current?.audioCtx;
      if (!ctx || ctx.state === 'running') return;
      try {
        const silent = ctx.createBuffer(1, 1, ctx.sampleRate);
        const src = ctx.createBufferSource();
        src.buffer = silent;
        src.connect(ctx.destination);
        src.start(0); // synchroon binnen gesture — ontgrendelt Safari/iOS
      } catch (_) {}
      ctx.resume();
    };
    // touchstart vuurt vroeg in het gebaar (iOS); pointerdown dekt muis + stylus; keydown dekt toetsenbord
    const UNLOCK_EVENTS = [
      ['touchstart', { passive: true }],
      ['pointerdown', undefined],
      ['keydown',    undefined],
    ];
    UNLOCK_EVENTS.forEach(([type, opts]) => window.addEventListener(type, unlockAudio, opts));

    // bfcache-fix: als de browser de pagina herstelt uit de back-forward cache
    // loopt de scheduler-timer gewoon door. Stop alles zodra dat gedetecteerd wordt.
    const resetPlayback = () => {
      schedulerRef.current?.pause();
      // Cut off any audio that was queued in the AudioContext before suspend.
      samplerRef.current?.silenceAll();
      setIsPlaying(false);
      setIsRecording(false);
      loopingPatternIdRef.current = null;
      loopRangeRef.current = null;
      setLoopRange(null);
      slotTimesRef.current = null; // force rebuild on next play
    };

    // bfcache + iPad PWA standalone reopens — always reset, not only when persisted
    const onPageShow = () => resetPlayback();
    window.addEventListener('pageshow', onPageShow);

    // Tab-wissel (naar een ander venster/app en terug) mag de playback NIET stoppen.
    //
    // - Verborgen: browsers throttelen setTimeout (~1×/sec), waardoor de scheduler met
    //   z'n 50ms-vooruitblik de audio niet meer kan voeden → geluid valt stil. Daarom
    //   plannen we dan veel verder vooruit (1,5s), zodat de loop dóórspeelt.
    // - Zichtbaar: lage latency terugzetten, context resumen indien nodig, en NIET
    //   resetPlayback() aanroepen — de loop loopt gewoon door (de scheduler heeft een
    //   eigen drift-resync). Alleen als de context écht weg/gesloten is herstellen we 'm.
    const onVisibility = async () => {
      const sched = schedulerRef.current;
      if (document.visibilityState === 'hidden') {
        if (sched) sched.scheduleAheadTime = 1.5;
        return;
      }
      if (sched) sched.scheduleAheadTime = 0.05;
      const ctx = samplerRef.current?.audioCtx;
      try {
        if (!ctx || ctx.state === 'closed') {
          resetPlayback();
          const newCtx = await samplerRef.current.resetAudioContext();
          if (sched && newCtx) sched.setAudioContext(newCtx);
        } else if (ctx.state !== 'running') {
          // 'suspended' (Chrome/Safari) of 'interrupted' (alleen WebKit/Safari) → hervatten
          await ctx.resume();
        }
      } catch (_) {}
    };
    document.addEventListener('visibilitychange', onVisibility);

    // First mount: ensure scheduler isn't carrying over state from a previous session
    resetPlayback();

    return () => {
      mounted = false;
      schedulerRef.current.stop();
      UNLOCK_EVENTS.forEach(([type]) => window.removeEventListener(type, unlockAudio));
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []); // Run once on mount

  // Cursor: AudioContext-clock interval — exact dezelfde klok als de audio scheduler
  useEffect(() => {
    if (!isPlaying) return;
    // Sample output-latency ÉÉN keer bij start. Live per frame lezen liet de cursor
    // verspringen t.o.v. al ingeplande audio bij OS-herrapportage. baseLatency wordt
    // bewust weggelaten: de canonieke "wanneer hoorbaar"-tijd is geplande tijd +
    // outputLatency. (Safari kan negatief rapporteren → Math.abs.) Plus een vaste
    // WebKit-correctie omdat Safari outputLatency structureel te laag rapporteert.
    const ctx0 = schedulerRef.current?.audioCtx;
    latencyOffsetMsRef.current =
      (ctx0 ? Math.abs(ctx0.outputLatency || 0) * 1000 : 0) +
      (IS_WEBKIT ? WEBKIT_LATENCY_CORRECTION_MS : 0);
    const id = setInterval(() => {
      const sched = schedulerRef.current;
      if (!sched?.isPlaying || !sched.audioCtx) return;
      const ctx = sched.audioCtx;
      const elapsed = (ctx.currentTime - sched.playStartAudioTime) * 1000 - latencyOffsetMsRef.current + cursorOffsetMsRef.current;
      if (elapsed < 0) return;

      // Use precomputed slot time table when available (variable tempo), fall back to constant BPM
      let globalSlot;
      if (slotTimesRef.current) {
        globalSlot = getSlotAtElapsed(slotTimesRef.current, elapsed);
      } else {
        const spsMs = sched.getSecondsPerSlot() * 1000;
        if (spsMs <= 0) return;
        const loopLen = sched.totalSlots - sched.loopStart;
        if (loopLen <= 0) return;
        globalSlot = sched.loopStart + (Math.floor(elapsed / spsMs) % loopLen);
      }

      const currentSong = songRef.current;
      if (!currentSong) return;

      // Vind de regel die NU speelt.
      let remaining = globalSlot;
      let currentPattern = null;
      for (const p of currentSong) {
        if (remaining < p.anak.length) { currentPattern = p; break; }
        remaining -= p.anak.length;
      }

      // Realtime BPM (goud) alleen tonen als de regel die nú speelt zélf actieve
      // tempo-automation heeft (punten + enabled). Staat die regel OFF (of heeft 'm
      // geen punten), dan speelt 'ie globaal → grijs/globaal, ook als een ándere
      // regel wél automation heeft.
      const lineActive = !!currentPattern && Array.isArray(currentPattern.tempoTrack)
        && currentPattern.tempoTrack.length > 0 && currentPattern.tempoTrackEnabled !== false;
      setRealtimeBpm(lineActive ? Math.round(buildTempoAt(currentSong, bpmRef.current)(globalSlot)) : null);

      if (currentPattern) {
        setActiveSlot(prev => (
          prev && prev.patternId === currentPattern.id && prev.startIndex === remaining ? prev : {
            patternId: currentPattern.id,
            trackId: prev ? prev.trackId : 'anak',
            startIndex: remaining,
            endIndex: remaining,
          }
        ));
      }
    }, 16);
    return () => clearInterval(id);
   
  }, [isPlaying]);

  // Auto-scroll: zet de actieve sectie bovenaan zodra het afspelen er naartoe gaat
  const lastScrolledPatternRef = useRef(null);
  useEffect(() => {
    if (!isPlaying || !activeSlot) return;
    const id = activeSlot.patternId;
    if (id === lastScrolledPatternRef.current) return;
    lastScrolledPatternRef.current = id;
    document.getElementById(`block-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [isPlaying, activeSlot?.patternId]);

  // Lookahead-scroll: als de cursor de laatste maat ingaat, maak de volgende sectie alvast zichtbaar
  const lastPreScrolledRef = useRef(null);
  useEffect(() => {
    if (!isPlaying || !activeSlot) return;
    const currentIdx = song.findIndex(p => p.id === activeSlot.patternId);
    if (currentIdx < 0 || currentIdx >= song.length - 1) return;
    const currentPattern = song[currentIdx];
    if (activeSlot.startIndex < currentPattern.anak.length - 48) return; // nog niet in laatste maat
    const nextId = song[currentIdx + 1].id;
    if (lastPreScrolledRef.current === nextId) return;
    lastPreScrolledRef.current = nextId;
    document.getElementById(`block-${nextId}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [isPlaying, activeSlot?.patternId, activeSlot?.startIndex]);

  // Reset scroll trackers when playback stops
  useEffect(() => {
    if (!isPlaying) {
      lastScrolledPatternRef.current = null;
      lastPreScrolledRef.current = null;
    }
  }, [isPlaying]);

  // Wake Lock — voorkom dat iOS / Android het scherm uitschakelt zolang
  // de song speelt. iOS Safari (16.4+) en moderne Android browsers ondersteunen
  // navigator.wakeLock; op browsers zonder ondersteuning is dit een no-op.
  // De browser laat de lock automatisch los bij visibility-hidden, dus bij
  // terugkeer naar de tab vragen we hem opnieuw aan zolang we nog spelen.
  useEffect(() => {
    if (!isPlaying) return;
    if (!('wakeLock' in navigator)) return;
    let cancelled = false;
    let lock = null;

    const acquire = async () => {
      try {
        const next = await navigator.wakeLock.request('screen');
        if (cancelled) { try { await next.release(); } catch (_) {} return; }
        lock = next;
        next.addEventListener('release', () => { if (lock === next) lock = null; });
      } catch (_) { /* low-battery mode etc. — negeer */ }
    };

    acquire();

    const onVisible = () => {
      if (document.visibilityState === 'visible' && !lock && !cancelled) acquire();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      if (lock) { lock.release().catch(() => {}); lock = null; }
    };
  }, [isPlaying]);

  // Keep a ref to song so the scheduler closure can always read the latest version
  const bpmRef = useRef(bpm);
  useEffect(() => { bpmRef.current = bpm; }, [bpm]);

  const songRef = useRef(song);
  useEffect(() => {
    songRef.current = song;
    if (schedulerRef.current && !loopingPatternIdRef.current) {
      const total = song.reduce((sum, p) => sum + p.anak.length, 0);
      schedulerRef.current.setTotalSlots(total);
    }
  }, [song]);

  // Helper: map a global slot index to { patternId, localSlot }
  const globalToLocal = (globalSlot, songArr) => {
    let remaining = globalSlot;
    for (const p of songArr) {
      if (remaining < p.anak.length) return { patternId: p.id, localSlot: remaining };
      remaining -= p.anak.length;
    }
    const last = songArr[songArr.length - 1];
    return { patternId: last.id, localSlot: last.anak.length - 1 };
  };

  // Helper: map { patternId, localSlot } to a global slot index
  const localToGlobal = (patternId, localSlot, songArr) => {
    let offset = 0;
    for (const p of songArr) {
      if (p.id === patternId) return offset + localSlot;
      offset += p.anak.length;
    }
    return localSlot;
  };

  const toggleSolo = (track) => {
    const next = mutedTrackRef.current === track ? null : track;
    mutedTrackRef.current = next;
    setMutedTrack(next);
  };

  // Sync metronoomvolume live naar de scheduler
  useEffect(() => {
    if (schedulerRef.current) schedulerRef.current.clickVolume = metronomeVolume;
  }, [metronomeVolume]);

  // Sync clickWhilePlaying live bij wisselen van metronoommode tijdens playback
  useEffect(() => {
    const sched = schedulerRef.current;
    if (!sched || !isPlaying) return;
    const enabled = metronomeMode === 'on' || metronomeMode === '4+play' || metronomeMode === '8+play';
    sched.clickWhilePlaying = enabled;
    if (enabled) sched.playClickNow(); // directe klik bij inschakelen
  }, [metronomeMode, isPlaying]);

  // ── Tempo automation ──────────────────────────────────────────────────────

  // Precomputed slot→cumulative-ms table for variable-tempo cursor sync
  const slotTimesRef = useRef(null);

  /**
   * Build a function globalSlot → bpm using each pattern's tempoTrack.
   * Regels MÉT actieve automation (punten + enabled) spelen hun eigen curve. Alle
   * andere slots — OFF-regels of regels zonder punten — spelen op het GLOBALE tempo
   * (defaultBpm), zodat ze live met de BPM-knop mee veranderen. (Geen carry-over van
   * het vorige regel-tempo: dat gaf een 'vast' tempo dat je niet kon bijregelen en
   * botste met de grijze global-weergave.)
   */
  const buildTempoAt = (songArr, defaultBpm) => {
    return (globalSlot) => {
      let offset = 0;
      for (let p = 0; p < songArr.length; p++) {
        const pattern = songArr[p];
        const len = pattern.anak.length;
        if (globalSlot < offset + len) {
          const localSlot = globalSlot - offset;
          const track = pattern.tempoTrack;
          if (!track || track.length === 0 || pattern.tempoTrackEnabled === false) return defaultBpm;
          const sorted = [...track].sort((a, b) => a.slot - b.slot);
          if (localSlot <= sorted[0].slot) return sorted[0].bpm;
          if (localSlot >= sorted[sorted.length - 1].slot) return sorted[sorted.length - 1].bpm;
          for (let i = 0; i < sorted.length - 1; i++) {
            if (localSlot >= sorted[i].slot && localSlot <= sorted[i + 1].slot) {
              const t = (localSlot - sorted[i].slot) / (sorted[i + 1].slot - sorted[i].slot);
              return sorted[i].bpm + t * (sorted[i + 1].bpm - sorted[i].bpm);
            }
          }
          return defaultBpm;
        }
        offset += len;
      }
      return defaultBpm; // voorbij de laatste regel — globaal tempo
    };
  };

  // De BPM-indicator laat tijdens het spelen het tempo van de tempo-baan zien (goud).
  // Staat alles stil, dan doet hij hetzelfde voor de plek waar de cursor staat — anders
  // sprong de indicator bij elke stop terug naar het globale getal terwijl de song wel
  // degelijk het tempo-verloop volgt. Tijdens slepen of typen tonen we weer het globale
  // getal, want dát is het getal dat je op dat moment verandert.
  const cursorPattern = song.find(p => p.id === activeSlot?.patternId);
  const cursorTempoActive = !!cursorPattern
    && Array.isArray(cursorPattern.tempoTrack)
    && cursorPattern.tempoTrack.length > 0
    && cursorPattern.tempoTrackEnabled !== false;
  const idleTempoBpm = (cursorTempoActive && !bpmAdjusting && !bpmEditing)
    ? Math.round(buildTempoAt(song, bpm)(localToGlobal(activeSlot.patternId, activeSlot.startIndex, song)))
    : null;

  /** Precompute cumulative slot start times (ms) from loopStart to totalSlots. */
  const buildSlotTimesMs = (loopStart, totalSlots, getTempoAt) => {
    const n = totalSlots - loopStart;
    const times = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) {
      const bpmAtSlot = getTempoAt(loopStart + i);
      times[i + 1] = times[i] + (60000 / bpmAtSlot) / 12;
    }
    return { loopStart, times };
  };

  /** Binary-search the slot at a given elapsed ms, respecting loop. */
  const getSlotAtElapsed = (timesData, elapsedMs) => {
    if (!timesData) return 0;
    const { loopStart, times } = timesData;
    const loopDuration = times[times.length - 1];
    if (loopDuration <= 0) return loopStart;
    const cyclic = ((elapsedMs % loopDuration) + loopDuration) % loopDuration;
    let lo = 0, hi = times.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (times[mid] <= cyclic) lo = mid;
      else hi = mid - 1;
    }
    return loopStart + lo;
  };

  // Herbouw de cursor-tabel op het actuele tempo en her-anker de audioklok-referentie,
  // zodat de huidige slot op zijn plek blijft. Aanroepen bij élke tempo-wijziging tijdens
  // het spelen (globale BPM-knop én tempo-automation aan/uit/aanpassen) — anders blijft
  // de cursor op het oude tempo lopen terwijl de audio meteen meewisselt.
  const resyncCursorTempo = (bpmForTempo) => {
    const sched = schedulerRef.current;
    if (!isPlaying || !sched?.audioCtx || !slotTimesRef.current) return;
    const base = slotTimesRef.current.loopStart;
    const table = buildSlotTimesMs(base, sched.totalSlots, buildTempoAt(songRef.current, bpmForTempo));
    slotTimesRef.current = table;
    const offsetMs = table.times[sched.currentSlot - base] ?? 0;
    // nextNoteTime = audiotijd van currentSlot — exact dezelfde referentie als seekToSlot.
    sched.playStartAudioTime = sched.nextNoteTime - offsetMs / 1000;
  };

  // Keep tempo callback in sync with song + bpm state
  const tempoAtFnRef = useRef(null);
  useEffect(() => {
    tempoAtFnRef.current = buildTempoAt(song, bpm);
    if (schedulerRef.current) {
      schedulerRef.current.setTempoCallback((slot) => tempoAtFnRef.current(slot));
    }
   
  }, [song, bpm]);

  // Tempo-signatuur: verandert alleen als tempo-automation aan/uit gaat of punten wijzigen,
  // niet bij gewone noot-edits. Bij wijziging tijdens spelen: cursor opnieuw synchroniseren
  // met het nieuwe tempo (de tempoAtFnRef-effect hierboven heeft de audio al bijgewerkt).
  const tempoSignature = song.map(p =>
    `${p.tempoTrackEnabled !== false ? 1 : 0}:${(p.tempoTrack || []).map(t => `${t.slot}@${t.bpm}`).join(',')}`
  ).join('|');
  const prevTempoSigRef = useRef(tempoSignature);
  useEffect(() => {
    if (prevTempoSigRef.current === tempoSignature) return;
    prevTempoSigRef.current = tempoSignature;
    resyncCursorTempo(bpmRef.current);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tempoSignature, isPlaying]);

  const handleUpdateTempoTrack = (patternId, newTempoTrack) => {
    setSong(prev => prev.map(p => {
      if (p.id !== patternId) return p;
      // Tempo-automatisering is één schakelaar voor de hele song (de knop in de kop).
      // Een nieuwe baan volgt dus wat de rest van de song doet; is dit de éérste baan,
      // dan gaat hij aan, zodat een getekende curve meteen speelt. Haal je alle punten
      // weg, dan heeft de vlag van die regel geen betekenis meer.
      const hadNodes = (p.tempoTrack || []).length > 0;
      const hasNodes = newTempoTrack.length > 0;
      let tempoTrackEnabled = p.tempoTrackEnabled;
      if (!hadNodes && hasNodes) {
        const othersWithNodes = prev.filter(q => q.id !== p.id && (q.tempoTrack || []).length > 0);
        tempoTrackEnabled = othersWithNodes.length === 0
          || othersWithNodes.some(q => q.tempoTrackEnabled !== false);
      } else if (hadNodes && !hasNodes) tempoTrackEnabled = false;
      return { ...p, tempoTrack: newTempoTrack, tempoTrackEnabled };
    }));
  };

  // Global tempo panel open/close — incremented to signal all TempoTracks
  const [globalTempoOpenSignal, setGlobalTempoOpenSignal] = useState(0); // odd = open all, even = close all
  const handleToggleAllTempoOpen = () => setGlobalTempoOpenSignal(s => s + 1);

  const handleToggleAllTempoEnabled = () => {
    setSong(prev => {
      // Eén schakelaar voor de hele song: élke regel gaat in dezelfde stand, zodat er
      // geen regel stiekem kan afwijken. De stand lezen we af aan de regels die
      // daadwerkelijk een tempo-baan hebben — een lege regel speelt toch globaal.
      const withNodes = prev.filter(p => (p.tempoTrack || []).length > 0);
      if (withNodes.length === 0) return prev;
      const next = !withNodes.some(p => p.tempoTrackEnabled !== false);
      return prev.map(p => ({ ...p, tempoTrackEnabled: next }));
    });
  };

  const handleBpmChange = (delta) => {
    const newBpm = Math.max(20, Math.min(140, bpm + delta));
    setBpm(newBpm);
    if (schedulerRef.current) {
      schedulerRef.current.setBpm(newBpm);
      // Tijdens spelen: cursor herbouwen + klok her-ankeren zodat het tempo direct
      // meegaat (niet pas bij de volgende play/seek).
      resyncCursorTempo(newBpm);
    }
  };


  // Controleert of de browser het geluid echt start. Zo niet: één keer een nieuwe
  // context proberen (vaker maakt het in Chrome juist erger), en anders zeggen wat
  // helpt in plaats van stil niets te doen.
  const ensureAudio = () => {
    const check = async () => {
      const sampler = samplerRef.current;
      if (!sampler) return false;
      if (await sampler.clockRuns()) return true;
      if (!audioReplacedRef.current || sampler.audioCtx?.state === 'closed') {
        audioReplacedRef.current = true;
        errorLog.warn('App', 'audio clock did not start — replacing context', sampler.audioCode());
        schedulerRef.current?.setAudioContext(sampler.replaceContext());
        if (await sampler.clockRuns()) {
          if (!sampler._bridge) return true;
          if (await sampler.bridgeRuns()) { showToast(t('audioBridgeToast'), 'info', 8000); return true; }
        }
      }
      errorLog.error('App', 'audio clock does not start', sampler.audioCode());
      showToast(`${t('audioStuckToast')} (${sampler.audioCode()})`, 'error', 20000);
      return false;
    };
    audioCheckRef.current ??= check().finally(() => { audioCheckRef.current = null; });
    return audioCheckRef.current;
  };

  const togglePlay = async () => {
    // Alleen bij starten: het geluid moet lopen en de klanken moeten er zijn. Nog
    // eens drukken tijdens het wachten mag geen tweede start geven. Stoppen moet
    // altijd meteen kunnen, ook als het geluid vastzit.
    if (!isPlaying) {
      if (startPendingRef.current) return;
      startPendingRef.current = true;
      try {
        if (!(await ensureAudio())) return;
        if (soundsLoading) await samplerRef.current?.waitForKit(15000);
      } finally { startPendingRef.current = false; }
    }

    // Als vox-modus actief is, wacht tot samples geladen zijn
    if (sampleSetRef.current === 'vox') {
      await samplerRef.current?.waitForVox();
    }

    if (isPlaying && !isRecording) {
      schedulerRef.current.pause();
      samplerRef.current?.silenceAll();  // snijd audio af die al in het lookahead-venster stond
      setIsPlaying(false);
      setRealtimeBpm(null);
    } else if (isPlaying && isRecording) {
      schedulerRef.current.pause();
      samplerRef.current?.silenceAll();  // snijd audio af die al in het lookahead-venster stond
      setIsPlaying(false);
      setIsRecording(false);
    } else {
      // Bepaal loop-start en -einde: section-loop heeft prioriteit boven ruler-loop
      const lr = loopRangeRef.current;
      const activeSections = loopedSections.length > 0
        ? song.filter(p => loopedSections.includes(p.id))
        : null;
      const globalStart = activeSections
        ? localToGlobal(activeSections[0].id, 0, song)
        : lr
          ? localToGlobal(lr.patternId, lr.startSlot, song)
          : activeSlot
            ? localToGlobal(activeSlot.patternId, activeSlot.startIndex - (activeSlot.startIndex % 48), song)
            : 0;
      const loopEnd = activeSections
        ? localToGlobal(activeSections[activeSections.length - 1].id, 0, song) + activeSections[activeSections.length - 1].anak.length
        : lr
          ? localToGlobal(lr.patternId, lr.endSlot, song)
          : song.reduce((sum, p) => sum + p.anak.length, 0);
      // Zorg dat de scheduler ook de juiste loopStart+totalSlots heeft
      const hasExplicitLoop = !!(activeSections || lr);
      if (hasExplicitLoop) schedulerRef.current.setLoopBounds(globalStart, loopEnd);
      schedulerRef.current.stopAtEnd = !hasExplicitLoop;
      schedulerRef.current.onStopAtEnd = () => {
        setIsPlaying(false);
        setRealtimeBpm(null);
      };
      slotTimesRef.current = buildSlotTimesMs(globalStart, loopEnd, buildTempoAt(song, bpm));

      if (metronomeMode === '4') {
        schedulerRef.current.clickWhilePlaying = false;
        setIsPlaying(true);
        schedulerRef.current.startPlayPrecount(globalStart, 4);
      } else if (metronomeMode === '8') {
        schedulerRef.current.clickWhilePlaying = false;
        setIsPlaying(true);
        schedulerRef.current.startPlayPrecount(globalStart, 8);
      } else if (metronomeMode === '4+play') {
        schedulerRef.current.clickWhilePlaying = true;
        setIsPlaying(true);
        schedulerRef.current.startPlayPrecount(globalStart, 4);
      } else if (metronomeMode === '8+play') {
        schedulerRef.current.clickWhilePlaying = true;
        setIsPlaying(true);
        schedulerRef.current.startPlayPrecount(globalStart, 8);
      } else {
        schedulerRef.current.clickWhilePlaying = metronomeMode === 'on';
        setIsPlaying(true);  // directe UI-respons; play() zet daarna de scheduler-state
        await schedulerRef.current.play(false, globalStart);
      }
      const { patternId, localSlot } = globalToLocal(globalStart, song);
      setActiveSlot(prev => prev ? { ...prev, patternId, startIndex: localSlot, endIndex: localSlot } : prev);
    }
  };


  const handleClearRulerLoop = () => {
    loopRangeRef.current = null;
    setLoopRange(null);
    loopingPatternIdRef.current = null;
    setLoopedSections([]);
    if (schedulerRef.current) {
      const total = song.reduce((sum, p) => sum + p.anak.length, 0);
      schedulerRef.current.setLoopBounds(0, total);
      schedulerRef.current.stopAtEnd = true;
      // Resync the visual cursor to the new loop bounds so it doesn't drift.
      if (isPlaying) {
        slotTimesRef.current = null; // force constant-BPM fallback
      }
    }
  };

  const handleToggleSectionLoop = (patternId) => {
    setLoopedSections(prev => {
      const next = prev.includes(patternId)
        ? prev.filter(id => id !== patternId)
        : [...prev, patternId];

      if (next.length === 0) {
        // Alle sections gedeactiveerd → volledige song
        loopRangeRef.current = null;
        setLoopRange(null);
        loopingPatternIdRef.current = null;
          if (schedulerRef.current) {
          const total = songRef.current.reduce((sum, p) => sum + p.anak.length, 0);
          schedulerRef.current.stopAtEnd = true;
          if (isPlaying) {
            // Maak huidige loop af tot het einde van de regel, dan door met de rest van de song
            const currentLoopEnd = schedulerRef.current.totalSlots;
            schedulerRef.current.setPendingLoopAfterCurrentLoop(currentLoopEnd, total);
            schedulerRef.current.onLoopSwitch = (start, end) => {
              slotTimesRef.current = buildSlotTimesMs(start, end, buildTempoAt(songRef.current, bpmRef.current));
              // playStartAudioTime wordt door de scheduler bij de loop-wissel herankerd (nextNote)
            };
          } else {
            schedulerRef.current.setLoopBounds(0, total);
          }
        }
      } else {
        // Bepaal globale range: van begin eerste geloopte section t/m einde laatste
        const ordered = songRef.current.filter(p => next.includes(p.id));
        const firstId = ordered[0].id;
        const lastPattern = ordered[ordered.length - 1];
        const globalStart = localToGlobal(firstId, 0, songRef.current);
        const globalEnd = localToGlobal(lastPattern.id, 0, songRef.current) + lastPattern.anak.length;
        // Wis ruler-loopRange zodat section-loop voorrang heeft
        loopRangeRef.current = null;
        setLoopRange(null);
        loopingPatternIdRef.current = null;
          if (schedulerRef.current) {
          schedulerRef.current.stopAtEnd = false;
          if (isPlaying) {
            schedulerRef.current.setPendingLoopAfterCurrentMeasure(globalStart, globalEnd);
            schedulerRef.current.onLoopSwitch = (start, end) => {
              slotTimesRef.current = buildSlotTimesMs(start, end, buildTempoAt(songRef.current, bpmRef.current));
            };
          } else {
            schedulerRef.current.setLoopBounds(globalStart, globalEnd);
            schedulerRef.current.setCurrentSlot(globalStart);
            slotTimesRef.current = buildSlotTimesMs(globalStart, globalEnd, buildTempoAt(songRef.current, bpm));
          }
        }
      }
      return next;
    });
  };

  const handleRulerLoop = (patternId, startSlot, endSlot) => {
    if (!schedulerRef.current) return;
    const globalStart = localToGlobal(patternId, 0, song);
    const pattern = song.find(p => p.id === patternId);
    if (!pattern) return;
    const clampedEnd = Math.min(pattern.anak.length, endSlot);
    const loopStartGlobal = globalStart + startSlot;
    const loopEndGlobal = globalStart + clampedEnd;
    const newLoopRange = { patternId, startSlot, endSlot: clampedEnd };
    // UI direct updaten zodat de loopbar al zichtbaar is
    loopRangeRef.current = newLoopRange;
    setLoopRange(newLoopRange);
    loopingPatternIdRef.current = patternId;
    if (schedulerRef.current) schedulerRef.current.stopAtEnd = false;
    if (isPlaying) {
      // Zet pending loop — scheduler wisselt na einde huidige maat (max 1 maat wachten)
      schedulerRef.current.setPendingLoopAfterCurrentMeasure(loopStartGlobal, loopEndGlobal);
      // Wanneer de scheduler de wissel uitvoert, herbouw slotTimesRef
      schedulerRef.current.onLoopSwitch = (start, end) => {
        slotTimesRef.current = buildSlotTimesMs(start, end, buildTempoAt(songRef.current, bpmRef.current));
      };
    } else {
      schedulerRef.current.setLoopBounds(loopStartGlobal, loopEndGlobal);
      schedulerRef.current.setCurrentSlot(loopStartGlobal);
      slotTimesRef.current = buildSlotTimesMs(loopStartGlobal, loopEndGlobal, buildTempoAt(song, bpm));
    }
  };

  // Eén bron-van-waarheid voor seeken tijdens afspelen. handleSeek / rewind / stepBack
  // gaan hier allemaal doorheen, zodat cursor en audio na een sprong niet kunnen
  // divergeren. Loopgrenzen blijven intact; de playhead is losgekoppeld van loopStart.
  const seekToSlot = (globalSlot) => {
    const sched = schedulerRef.current;
    const ctx = sched?.audioCtx;
    if (!sched || !ctx) return;
    // Bij een expliciete loop is de basis loopStart (nodig voor correcte wrap);
    // zonder loop (stopAtEnd) is de basis 0 zodat je overal in de song kunt seeken.
    const base = sched.stopAtEnd ? 0 : sched.loopStart;
    const target = Math.max(base, Math.min(globalSlot, sched.totalSlots - 1));
    // Slot-tijd-tabel die [base, totalSlots] dekt — herbouw als die niet meer klopt.
    let table = slotTimesRef.current;
    if (!table || table.loopStart !== base ||
        table.times.length !== (sched.totalSlots - base + 1)) {
      const tempoFn = tempoAtFnRef.current || buildTempoAt(songRef.current, bpmRef.current);
      table = buildSlotTimesMs(base, sched.totalSlots, tempoFn);
      slotTimesRef.current = table;
    }
    const offsetMs = table.times[target - base] ?? 0;
    // Snijd audio af die al in het lookahead-venster stond zodat oude noten niet doorklinken.
    samplerRef.current?.silenceAll();
    const delay = 0.02;
    const nextNoteTime = ctx.currentTime + delay;
    sched.currentSlot = target;
    sched.nextNoteTime = nextNoteTime;
    // elapsed=offsetMs ↔ slot `target`, in exact hetzelfde variabel-tempo model als de cursor.
    sched.playStartAudioTime = nextNoteTime - offsetMs / 1000;
    clearTimeout(sched.timerID);
    sched.scheduler();
  };


  const handleSeek = (patternId, localSlot) => {
    if (!isPlaying || !schedulerRef.current) return;
    const globalSlot = localToGlobal(patternId, localSlot, song);
    seekToSlot(globalSlot);
    setActiveSlot(prev => prev ? { ...prev, patternId, startIndex: localSlot, endIndex: localSlot } : prev);
  };


  // Cursor een aantal slots vooruit (positief) of achteruit (negatief). Loopt
  // door naar de volgende of vorige regel en stopt aan het begin en eind van de
  // song. De teller zorgt dat de regel meescrollt als de cursor uit beeld loopt.
  const moveCursor = (deltaSlots) => {
    if (!activeSlot || song.length === 0) return;
    const stap = Math.abs(deltaSlots) || 1;
    const totaal = song.reduce((n, p) => n + p.anak.length, 0);
    const huidig = localToGlobal(activeSlot.patternId, activeSlot.startIndex, song);
    // Landen op hele stappen van het raster, gerekend vanaf het begin van de maat.
    // Elke rasterwaarde (2, 3, 4, 6, 12, 16) past een geheel aantal keer in een maat
    // van 48 slots, en elke regel begint op een maatgrens — een veelvoud vanaf het
    // begin van de song valt dus samen met een veelvoud vanaf het begin van de maat.
    // Stond de cursor ertussenin, bijvoorbeeld na shift+pijl of na het wisselen van
    // rasterkeuze, dan schuift hij mee naar de eerstvolgende hele positie.
    const laatste = Math.floor((totaal - 1) / stap) * stap;
    const doel = Math.max(0, Math.min(laatste, deltaSlots > 0
      ? Math.floor(huidig / stap) * stap + stap
      : Math.ceil(huidig / stap) * stap - stap));
    if (doel === huidig) return;
    const { patternId, localSlot } = globalToLocal(doel, song);
    setActiveSlot(prev => (prev ? { ...prev, patternId, startIndex: localSlot, endIndex: localSlot } : prev));
    setActivePatternId(patternId);
    setCursorNudge(c => c + 1);
  };

  // Cursor naar een ander spoor (anak/indung) zonder de muis. inputMode moet mee,
  // want daar leest het opschuiven van de cursor na een getypte noot uit.
  const setCursorTrack = (trackId) => {
    if (!trackId || !activeSlot || activeSlot.trackId === trackId) return;
    setActiveSlot(prev => (prev ? { ...prev, trackId } : prev));
    setInputMode(trackId);
  };

  // Preview-only trigger — speelt het geluid in de gevraagde track zonder
  // ook in de actieve pattern te schrijven. Gebruikt door SettingsPanel
  // om de gain/pitch-aanpassingen per track te kunnen beluisteren.
  const handlePreviewSound = (sound, track) => {
    samplerRef.current?.play(sound, track);
  };

  const handleGongFromInstrument = () => {
    if (isLocked) return;
    samplerRef.current?.playGong();
    if (!activeSlot) return;
    const pat = song.find(p => p.id === activeSlot.patternId);
    if (!pat) return;
    // Werk op beat-niveau (12 slots) — gelijk aan de getoonde gong-box. Staat er al
    // een gong in deze beat, dan verwijderen we 'm (vergevingsgezind: de cursor hoeft
    // niet exact op de gong te staan, handig als het niet gequantiseerd is); anders
    // voegen we 'm toe op de beat-start.
    const beatStart = Math.floor(activeSlot.startIndex / 12) * 12;
    const hasGongInBeat = (pat.gong || []).some(g => g >= beatStart && g < beatStart + 12);
    if (hasGongInBeat) {
      setSong(prev => prev.map(p => p.id === activeSlot.patternId
        ? { ...p, gong: (p.gong || []).filter(g => g < beatStart || g >= beatStart + 12) }
        : p));
    } else {
      handleGongToggle(activeSlot.patternId, beatStart);
    }
  };

  const handleDrumTrigger = (symbol, naturalTrack) => {
    // Speel altijd het geluid af, ook zonder actieve slot
    if (symbol !== '.') {
      const trackForSound = activeSlot ? activeSlot.trackId : (naturalTrack || 'anak');
      samplerRef.current?.play(symbol, trackForSound);
      ensureAudio(); // op de achtergrond: meldt het als de browser stil blijft
    }
    if (isLocked) return;
    if (!inputEnabled) return;
    if (!activeSlot && !isRecording) return;

    const now = Date.now();
    const timeDiff = now - drumTapRef.current.time;

    // THE RULE: You play strictly on ONE set (Anak OR Indung) at a time.
    // The active row is purely dictated by where the cursor is placed (activeSlot.trackId).
    // The drumset symbols themselves naturally float to the top or bottom of that selected line.
    const targetTrack = activeSlot ? activeSlot.trackId : 'anak';

    let targetSlotIndex = activeSlot ? activeSlot.startIndex : 0;
    let targetPatternId = activeSlot ? activeSlot.patternId : song[0]?.id;
    let advanceCursor = false;
    let nextCursorIndex = activeSlot ? activeSlot.startIndex : 0;
    let nextCursorPatternId = activeSlot ? activeSlot.patternId : song[0]?.id;

    if (isRecording) {
       // Live recording: scheduler loopt ~1 slot voor door lookahead — corrigeer
       const rawSlot = schedulerRef.current.currentSlot;
       const slotsAhead = Math.round((schedulerRef.current.scheduleAheadTime * schedulerRef.current.bpm * 12) / 60);
       const correctedGlobalSlot = Math.max(schedulerRef.current.loopStart, rawSlot - slotsAhead);
       let { patternId: recPatternId, localSlot: recLocal } = globalToLocal(correctedGlobalSlot, song);
       if (autoQuantize) recLocal = Math.round(recLocal / gridResolution) * gridResolution;
       targetSlotIndex = recLocal;
       targetPatternId = recPatternId;
       advanceCursor = false; // AudioScheduler handles visual playhead movement
       
    } else {
       // 'write' mode logic: 
       // User can write to the top line AND bottom line of the ACTIVE ROW simultaneously.
       
       // Lengte van déze regel — niet hardgecodeerd 192, want een regel kan korter
       // of langer zijn als je maten toevoegt of weghaalt.
       const activePatt = song.find(p => p.id === activeSlot?.patternId) || song[0];
       const currentMaxSlots = activePatt.anak.length;
       const volgendePatt = song[song.findIndex(p => p.id === activePatt.id) + 1];

       // Een positie voorbij het eind van de regel schuift door naar de volgende
       // regel, net als met de pijltjes. Is er geen volgende regel, dan blijft hij
       // op de laatste positie staan. Vroeger sprong hij terug naar het begin van
       // dezelfde regel en overschreef je ongemerkt wat je net had ingevoerd.
       const doorschuiven = (slot, patternId) => {
          if (slot < currentMaxSlots) return { patternId, slot };
          if (volgendePatt) {
             return { patternId: volgendePatt.id, slot: Math.min(slot - currentMaxSlots, volgendePatt.anak.length - 1) };
          }
          return { patternId, slot: currentMaxSlots - 1 };
       };

       if (timeDiff < 80 && drumTapRef.current.symbolHand !== getHandForSound(symbol)) { 
          // Simultaneous hit on DIFFERENT HANDS (top & bottom keys) - place them on the exact same slot
          targetSlotIndex = drumTapRef.current.slotIndex; 
       } else if (drumTapRef.current.trackId === targetTrack && timeDiff < 800) {
          // Rapid tap on the SAME hand/track in sequence (to write 8ths/16ths consecutively)
          if (timeDiff < 300) {
             targetSlotIndex = drumTapRef.current.slotIndex + 3; // 16th note spacing
          } else {
             targetSlotIndex = drumTapRef.current.slotIndex + 6; // 8th note spacing
          }
          if (magneticInput) {
             targetSlotIndex = Math.round(targetSlotIndex / gridResolution) * gridResolution;
          }
       } else {
          // EITHER enough time passed to start a new grouping. Write exactly at the cursor!
          targetSlotIndex = activeSlot ? activeSlot.startIndex : 0; 
          if (magneticInput) {
             targetSlotIndex = Math.round(targetSlotIndex / gridResolution) * gridResolution;
          }
       }
       const schrijfPlek = doorschuiven(targetSlotIndex, targetPatternId);
       targetPatternId = schrijfPlek.patternId;
       targetSlotIndex = schrijfPlek.slot;

       advanceCursor = true;
       // Advance cursor by the active grid resolution (Q setting).
       const cursorPlek = doorschuiven(activeSlot.startIndex + gridResolution, nextCursorPatternId);
       nextCursorPatternId = cursorPlek.patternId;
       nextCursorIndex = cursorPlek.slot;
    }

    // Register this tap immediately for the next calculation
    drumTapRef.current = { 
       time: now, 
       slotIndex: targetSlotIndex, 
       trackId: targetTrack,
       symbolHand: getHandForSound(symbol)
    };

    setUndoStack(prev => [...prev.slice(-49), song]);
    setRedoStack([]);

    setSong(prevSong => {
      const currentPatternIdx = prevSong.findIndex(p => p.id === targetPatternId);
      if (currentPatternIdx === -1) return prevSong;

      let modifiedPattern;
      
      // If the user hit '.' (Rust) and has a range selected natively, clear the entire range instead of just writing 1 dot.
      if (symbol === '.' && activeSlot && activeSlot.startIndex !== activeSlot.endIndex) {
         const start = Math.min(activeSlot.startIndex, activeSlot.endIndex);
         const end = Math.max(activeSlot.startIndex, activeSlot.endIndex);
         
         modifiedPattern = JSON.parse(JSON.stringify(prevSong[currentPatternIdx]));
         for (let i = start; i <= end; i++) {
            modifiedPattern[targetTrack][i] = { top: (i % 12 === 0) ? '.' : '', bottom: (i % 12 === 0) ? '.' : '' };
         }
      } else {
         modifiedPattern = writeSymbolToPattern(prevSong[currentPatternIdx], targetTrack, targetSlotIndex, symbol);

         // Auto-fill: place rest only at the single preceding grid position.
         // Starting from beatStart caused multiple consecutive dots — now we only
         // fill the one slot immediately before the new note.
         if (symbol !== SYMBOL_REST) {
           const hand = getHandForSound(symbol);
           const step = gridResolution;
           const prevPos = Math.floor((targetSlotIndex - 1) / step) * step;
           if (prevPos >= 0 && prevPos < targetSlotIndex) {
             const slot = modifiedPattern[targetTrack][prevPos];
             if (hand === 'top' || hand === 'both') {
               if (!slot.top) slot.top = SYMBOL_REST;
             }
             if (hand === 'bottom' || hand === 'both') {
               if (!slot.bottom) slot.bottom = SYMBOL_REST;
             }
           }
         }
      }

      const nextSong = [...prevSong];
      nextSong[currentPatternIdx] = modifiedPattern;
      return nextSong;
    });

    if (advanceCursor) {
      setActiveSlot(prevSlot => {
        if (!prevSlot) return prevSlot;
        // The cursor itself always visually highlights what inputMode says is active
        return { patternId: nextCursorPatternId, trackId: inputMode, startIndex: nextCursorIndex, endIndex: nextCursorIndex };
      });
      // Stapte de cursor naar een andere regel, maak die dan actief en breng hem
      // in beeld — anders typ je verder in een regel die je niet ziet.
      if (nextCursorPatternId !== activeSlot?.patternId) {
        setActivePatternId(nextCursorPatternId);
        setCursorNudge(c => c + 1);
      }
    }
  };


  // ---- MY PATTERNS / SNIPPET LIBRARY FLOWS ----
  // Kernopslag (cloud of lokaal). Geen duplicaatcheck — die zit in handleSaveSnippet.
  const _persistSnippet = async (name, folder, data, replaceId = null) => {
    const payload = {
      // Old localStorage entries use Date.now() string ids; only forward valid uuids.
      id: typeof replaceId === 'string' && /^[0-9a-f-]{36}$/i.test(replaceId) ? replaceId : null,
      name,
      folder: folder || 'Algemeen',
      data: JSON.parse(JSON.stringify(data)),
    };
    if (user) {
      try {
        await cloudSnippetSave(payload);
        return;
      } catch (err) {
         
        console.error('Cloud snippet save failed:', err);
        alert(t('snippetCloudSaveFailed'));
      }
    }
    const newSnippet = {
      id: replaceId || Date.now().toString(),
      name, folder: payload.folder, data: payload.data,
    };
    if (replaceId) {
      setLocalSavedSnippets(prev => prev.map(s => s.id === replaceId ? newSnippet : s));
    } else {
      setLocalSavedSnippets(prev => [...prev, newSnippet]);
    }
  };

  // Snippet opslaan vanuit de UI. Bij een nieuwe save (geen replaceId) met een al
  // bestaande naam in dezelfde map → keuze: overschrijven / nummeren / annuleren
  // (zelfde gedrag als songs).
  const handleSaveSnippet = async (name, folder, data, replaceId = null) => {
    const cleanName = (name || '').trim() || 'Naamloos';
    const cleanFolder = (folder || 'Algemeen').trim() || 'Algemeen';
    if (!replaceId) {
      const existing = savedSnippets.find(s => s.name === cleanName && (s.folder || 'Algemeen') === cleanFolder);
      if (existing) {
        setSnippetOverwritePrompt({ name: cleanName, folder: cleanFolder, existing, data: JSON.parse(JSON.stringify(data)) });
        return;
      }
    }
    await _persistSnippet(cleanName, cleanFolder, data, replaceId);
  };

  // Keuze uit het dubbele-snippetnaam-dialoog: bestaand patroon overschrijven.
  const confirmSnippetOverwrite = async () => {
    const p = snippetOverwritePrompt;
    if (!p) return;
    setSnippetOverwritePrompt(null);
    await _persistSnippet(p.name, p.folder, p.data, p.existing.id);
    showToast(t('overwrittenToast')(p.name));
  };

  // Keuze uit het dubbele-snippetnaam-dialoog: als genummerde naam opslaan.
  const confirmSnippetNumbered = async () => {
    const p = snippetOverwritePrompt;
    if (!p) return;
    setSnippetOverwritePrompt(null);
    const uniqueName = makeUniqueSnippetName(p.name, p.folder);
    await _persistSnippet(uniqueName, p.folder, p.data, null);
    showToast(t('savedAsToast')(uniqueName));
  };

  const handleDeleteSnippet = async (snippetId) => {
    const target = savedSnippets.find(s => s.id === snippetId);
    const name = target?.name || t('thisPattern');
    if (!window.confirm(t('confirmDeleteSnippet')(name))) return;
    if (user) {
      try {
        await cloudSnippetRemove(snippetId);
        showToast(t('snippetDeletedToast')(name));
        return;
      } catch (err) {
         
        console.error('Cloud snippet delete failed:', err);
        alert(t('snippetCloudDeleteFailed'));
        return;
      }
    }
    setLocalSavedSnippets(prev => prev.filter(s => s.id !== snippetId));
    showToast(t('snippetDeletedToast')(name));
  };

  // Silent delete (no confirm) — used by bulk-delete which prompts once up front.
  const handleDeleteSnippetSilently = async (snippetId) => {
    if (user) {
      try { await cloudSnippetRemove(snippetId); }
      catch (err) { console.error('Snippet bulk delete failed:', err); }
    } else {
      setLocalSavedSnippets(prev => prev.filter(s => s.id !== snippetId));
    }
  };

  const handleRenameSnippet = async (snippet, newName) => {
    const trimmed = (newName || '').trim();
    if (!trimmed || trimmed === snippet.name) return;
    if (user) {
      try {
        await cloudSnippetSave({ id: snippet.id, name: trimmed, folder: snippet.folder || 'Algemeen', data: snippet.data });
        showToast(t('renamedToast')(trimmed));
      } catch (err) { console.error('Snippet rename failed:', err); alert(t('renameFailed')); }
    } else {
      setLocalSavedSnippets(prev => prev.map(s => s.id === snippet.id ? { ...s, name: trimmed } : s));
      showToast(t('renamedToast')(trimmed));
    }
  };

  const handleMoveSnippetToFolder = async (snippet, targetFolder) => {
    const folder = (targetFolder || '').trim() || 'Algemeen';
    if ((snippet.folder || 'Algemeen') === folder) return;
    if (user) {
      try {
        await cloudSnippetSave({ id: snippet.id, name: snippet.name, folder, data: snippet.data });
        showToast(t('movedToast')(folder));
      } catch (err) { console.error('Snippet move failed:', err); alert(t('moveFailed')); }
    } else {
      setLocalSavedSnippets(prev => prev.map(s => s.id === snippet.id ? { ...s, folder } : s));
      showToast(t('movedToast')(folder));
    }
  };

  const handleRenameSnippetFolder = async (oldName, newName) => {
    const trimmed = (newName || '').trim();
    if (!trimmed || trimmed === oldName) return;
    const inFolder = savedSnippets.filter(s => (s.folder || 'Algemeen') === oldName);
    if (user) {
      for (const s of inFolder) {
        try { await cloudSnippetSave({ id: s.id, name: s.name, folder: trimmed, data: s.data }); }
        catch (err) { console.error('Snippet folder rename failed for', s.name, err); }
      }
    } else {
      setLocalSavedSnippets(prev => prev.map(s => (s.folder || 'Algemeen') === oldName ? { ...s, folder: trimmed } : s));
    }
    showToast(t('folderRenamedToast')(oldName, trimmed));
  };


  const handleExportSnippets = () => {
    const encoded = encodeData(savedSnippets);
    const blob = new Blob([encoded], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kendang-snippets-${new Date().toISOString().slice(0, 10)}.kendang`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportSnippets = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (ev) => {
      try {
        const imported = decodeData(ev.target.result);
        if (!Array.isArray(imported)) throw new Error();
        const existingNames = new Set(savedSnippets.map(s => `${s.folder || 'Algemeen'}::${s.name}`));
        const nieuwen = imported.filter(s => s.name && !existingNames.has(`${s.folder || 'Algemeen'}::${s.name}`));
        if (user) {
          for (const s of nieuwen) {
            try { await cloudSnippetSave({ id: null, name: s.name, folder: s.folder, data: s.data }); }
            catch (err) { console.error('Snippet import failed for', s.name, err); }
          }
        } else {
          setLocalSavedSnippets(prev => [...prev, ...nieuwen.map(s => ({ ...s, id: s.id || Date.now().toString() + Math.random() }))]);
        }
      } catch {
        alert(t('invalidLibrary'));
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };
  
  const handleInsertSnippet = (snippet) => {
     let targetPatternIdx = 0;
     let targetSlotIdx = 0;

     if (activeSlot) {
         targetPatternIdx = song.findIndex(p => p.id === activeSlot.patternId);
         targetSlotIdx = activeSlot.startIndex;
     }
     if (targetPatternIdx === -1) targetPatternIdx = 0;

     // Nieuw formaat: { anak, indung, gong }. Oud formaat: array (backward compat)
     const anakData   = snippet.data.anak   ?? snippet.data;
     const indungData = snippet.data.indung ?? null;
     const gongData   = snippet.data.gong   ?? null;
     const snippetLength = anakData.length;

     const newSong = [...song];
     // WRITE SNIPPET ACROSS FIXED 4-BAR PATTERNS (192 slots each), overflow to next pattern
     const BARS = 192;
     let snippetOffset = 0;
     let patIdx = targetPatternIdx;
     let patSlot = targetSlotIdx;
     let lastWrittenPatIdx = targetPatternIdx;
     let lastWrittenSlot = targetSlotIdx;

     while (snippetOffset < snippetLength) {
       if (patIdx >= newSong.length) {
         newSong.push(createEmptyPattern(`Regel ${newSong.length + 1}`));
       } else {
         // Create new array references so React's useMemo sees the change
         newSong[patIdx] = { ...newSong[patIdx], anak: [...newSong[patIdx].anak], indung: [...newSong[patIdx].indung] };
       }
       const pat = newSong[patIdx];
       const slotsToWrite = Math.min(snippetLength - snippetOffset, BARS - patSlot);

       for (let i = 0; i < slotsToWrite; i++) {
         const src = snippetOffset + i;
         const dst = patSlot + i;
         pat.anak[dst] = JSON.parse(JSON.stringify(anakData[src]));
         if (indungData && src < indungData.length)
           pat.indung[dst] = JSON.parse(JSON.stringify(indungData[src]));
       }

       if (gongData && gongData.length > 0) {
         const gongSet = new Set(pat.gong || []);
         for (const g of gongData) {
           if (g >= snippetOffset && g < snippetOffset + slotsToWrite)
             gongSet.add(patSlot + (g - snippetOffset));
         }
         pat.gong = Array.from(gongSet).sort((a, b) => a - b);
       }

       lastWrittenPatIdx = patIdx;
       lastWrittenSlot = patSlot + slotsToWrite;
       snippetOffset += slotsToWrite;
       patIdx++;
       patSlot = 0;
     }

     setUndoStack(prev => [...prev.slice(-49), song]);
     setRedoStack([]);
     setSong(newSong);

     if (activeSlot) {
        let nextCursor = lastWrittenSlot >= BARS ? 0 : lastWrittenSlot;
        if (magneticInput) nextCursor = Math.round(nextCursor / gridResolution) * gridResolution;
        setActiveSlot(prev => ({
          ...prev,
          patternId: newSong[lastWrittenPatIdx].id,
          startIndex: nextCursor,
          endIndex: nextCursor,
        }));
     }
  };

  const handleGongToggle = (patternId, blockStart) => {
     setSong(prev => prev.map(p => {
        if (p.id !== patternId) return p;
        const gong = p.gong || [];
        const isActive = gong.includes(blockStart);
        return { ...p, gong: isActive ? gong.filter(s => s !== blockStart) : [...gong, blockStart] };
     }));
  };

  return (
    <div className="app-container">
      <header className="app-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
          <div className="branding">
            <h1>Kendang Pasunanda</h1>
            <p>{t('appSubtitle')}</p>
            <p className="branding-credit">Powered by PUSAMADA</p>
          </div>

          {/* ── Song dropdown — naast de app naam ─────────────────────────── */}
          <div style={{ position: 'relative' }}>
            <button
              id="song-save-btn"
              onClick={() => setShowSongMenu(v => !v)}
              style={{ background: showSongMenu ? '#334155' : '#1e293b', color: '#e2e8f0', padding: '0.6rem 1rem', borderRadius: '6px', fontWeight: 400, letterSpacing: '0.01em', border: '1px solid var(--border-focus)', cursor: 'pointer', whiteSpace: 'nowrap' }}
              title={isModifiedSinceSave ? `${t('manageSong')} — ${t('unsavedChangesSuffix')}` : t('manageSong')}
            ><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-2px', marginRight: '5px' }}><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>{songName || t('songLabel')}{isModifiedSinceSave && <span style={{ color: '#fbbf24', marginLeft: 4 }}>•</span>}</button>

            {showSongMenu && (
              <>
                <div onClick={() => setShowSongMenu(false)} style={{ position: 'fixed', inset: 0, zIndex: 190 }} />
                <div style={{
                  position: 'fixed', top: '3.5rem', left: '0.5rem', zIndex: 200,
                  background: 'var(--panel-bg)', border: '1px solid #2b3650', borderRadius: '10px',
                  padding: '0.75rem', minWidth: '240px', maxWidth: 'calc(100vw - 1rem)',
                  maxHeight: 'calc(100dvh - 4.5rem)', overflowY: 'auto',
                  boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
                  display: 'flex', flexDirection: 'column', gap: '0.5rem',
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '-0.75rem -0.75rem 0.25rem', padding: '0.55rem 0.85rem', background: 'var(--header-bg)', borderRadius: '10px 10px 0 0', borderBottom: '1px solid #2b3650', boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.07)' }}>
                    <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 400, fontSize: '1rem', color: '#f1f5f9' }}><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.9 }}><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>{t('songLabel')}</span>
                    <button onClick={() => setShowSongMenu(false)} style={{ background: 'none', border: 'none', color: '#94a3b8', fontSize: '1.1rem', cursor: 'pointer', lineHeight: 1 }}>✕</button>
                  </div>
                  <input type="text" value={songName} onChange={(e) => setSongName(e.target.value)}
                    onFocus={(e) => e.target.scrollIntoView({ block: 'nearest', behavior: 'instant' })}
                    style={{ background: 'rgba(255,255,255,0.05)', color: '#e2e8f0', border: '1px solid #2b3650', borderRadius: '6px', padding: '0.5rem 0.7rem', fontSize: '16px' }}
                    placeholder={t('songNamePlaceholder')} />
                  {(() => {
                    const existingFolders = Array.from(new Set(savedSongs.map(s => s.folder || 'Algemeen'))).sort();
                    const isCustom = newSongFolderMode || (songFolder && !existingFolders.includes(songFolder));
                    return isCustom ? (
                      <input type="text" autoFocus value={songFolder}
                        onChange={(e) => setSongFolder(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Escape') { setSongFolder('Algemeen'); setNewSongFolderMode(false); } }}
                        onFocus={(e) => e.target.scrollIntoView({ block: 'nearest', behavior: 'instant' })}
                        onBlur={() => { if (!songFolder) setSongFolder('Algemeen'); setNewSongFolderMode(false); }}
                        style={{ background: 'rgba(255,255,255,0.05)', color: '#e2e8f0', border: '1px solid #2b3650', borderRadius: '6px', padding: '0.5rem 0.7rem', fontSize: '16px' }}
                        placeholder={t('folderPlaceholder')} />
                    ) : (
                      <select
                        value={songFolder || 'Algemeen'}
                        onChange={(e) => {
                          if (e.target.value === '__NEW__') { setSongFolder(''); setNewSongFolderMode(true); }
                          else setSongFolder(e.target.value);
                        }}
                        style={{ background: 'rgba(255,255,255,0.05)', color: '#e2e8f0', border: '1px solid #2b3650', borderRadius: '6px', padding: '0.5rem 0.7rem', fontSize: '16px', cursor: 'pointer' }}
                      >
                        {existingFolders.map(f => <option key={f} value={f}>{f}</option>)}
                        <option value="__NEW__">{t('newFolderOption')}</option>
                      </select>
                    );
                  })()}

                  {/* Three explicit save actions */}
                  <button
                    onClick={() => { handleUpdateSong(); if (!isLocked) setShowSongMenu(false); }}
                    disabled={!currentSongId}
                    style={{
                      background: (currentSongId && !isLocked) ? '#3b82f6' : 'rgba(255,255,255,0.02)',
                      color: (currentSongId && !isLocked) ? '#fff' : '#475569',
                      padding: '0.55rem', borderRadius: '6px', fontWeight: 'bold',
                      border: '1px solid', borderColor: (currentSongId && !isLocked) ? '#3b82f6' : '#334155',
                      cursor: !currentSongId ? 'default' : (isLocked ? 'not-allowed' : 'pointer'), fontSize: '0.85rem',
                    }}
                    title={isLocked ? t('practiceExitToSave') : (currentSongId ? t('songOverwriteTitle') : t('songNotLoaded'))}
                  ><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-2px', marginRight: '5px' }}><path d="M2.5 2.5h8l3 3v8a.5.5 0 0 1-.5.5h-10a.5.5 0 0 1-.5-.5z"/><path d="M5 2.5v3.2h5V2.5"/><rect x="4.5" y="8.5" width="7" height="5.5" rx="0.5"/></svg>{t('saveUpdate')}</button>

                  <button
                    onClick={() => { handleSaveAsNew(); if (!isLocked) setShowSongMenu(false); }}
                    style={{ background: isLocked ? 'rgba(255,255,255,0.02)' : '#10b981', color: isLocked ? '#475569' : '#fff', padding: '0.55rem', borderRadius: '6px', fontWeight: 'bold', border: isLocked ? '1px solid #334155' : 'none', cursor: isLocked ? 'not-allowed' : 'pointer', fontSize: '0.85rem' }}
                    title={isLocked ? t('practiceExitToSave') : t('saveAsNewTooltip')}
                  ><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-2px', marginRight: '5px' }}><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>{t('saveAsNew')}</button>

                  <div style={{ height: '1px', background: '#2b3650', margin: '0.2rem 0' }} />

                  <button onClick={() => { handleNewSong(); if (!isLocked) setShowSongMenu(false); }}
                    style={{ background: 'rgba(255,255,255,0.05)', color: isLocked ? '#475569' : '#e2e8f0', border: '1px solid #2b3650', borderRadius: '6px', padding: '0.5rem 0.8rem', textAlign: 'left', cursor: isLocked ? 'not-allowed' : 'pointer', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}
                    title={isLocked ? t('practiceExitToNew') : t('newSongTooltip')}
                  ><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/></svg>{t('newBtn')}</button>

                  <button onClick={() => { setShowSongLibrary(true); setShowSongMenu(false); }}
                    style={{ background: 'rgba(255,255,255,0.05)', color: '#e2e8f0', border: '1px solid #2b3650', borderRadius: '6px', padding: '0.5rem 0.8rem', textAlign: 'left', cursor: 'pointer', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}
                    title={t('songMenuOpenLibrary')}
                  ><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><ellipse cx="12" cy="5.5" rx="8" ry="3"/><circle cx="12" cy="5.5" r="1.2" fill="currentColor" stroke="none"/><path d="M4 10c0 1.66 3.58 3 8 3s8-1.34 8-3"/><path d="M4 14c0 1.66 3.58 3 8 3s8-1.34 8-3"/><path d="M4 18c0 1.66 3.58 3 8 3s8-1.34 8-3"/></svg>{t('libraryBtn')}</button>

                  {isAdmin && <>
                    <div style={{ height: '1px', background: '#2b3650', margin: '0.2rem 0' }} />
                    <button
                      onClick={async () => {
                        // Bevestiging: deze knop wordt soms per ongeluk geraakt.
                        if (!window.confirm(t('confirmPublishTemplate')(songName || 'Naamloos'))) return;
                        try {
                          await publishTemplate({
                            name: songName || 'Naamloos',
                            folder: songFolder || 'Algemeen',
                            bpm,
                            patterns: song.map(p => ({
                              name: p.name,
                              anak: p.anak,
                              indung: p.indung,
                              gong: p.gong || [],
                              tempoTrackEnabled: p.tempoTrackEnabled || false,
                              tempoTrack: p.tempoTrack || [],
                            })),
                          });
                          showToast(t('templatePublishedToast'));
                        } catch (err) { alert(err?.message ?? t('publishFailed')); }
                        setShowSongMenu(false);
                      }}
                      style={{ background: 'rgba(255,255,255,0.05)', color: '#d4af37', border: '1px solid #2b3650', borderRadius: '6px', padding: '0.5rem 0.8rem', textAlign: 'left', cursor: 'pointer', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}
                      title={t('publishTemplateTooltip')}
                    ><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="m7.5 4.27 9 5.15"/><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>{t('publishTemplateBtn')}</button>
                  </>}
                </div>
              </>
            )}
          </div>

          {/* ── Songbuilder (☰) — direct rechts naast song save knop ──── */}
          <button
            id="songbuilder-btn"
            onClick={handleOpenSongMap}
            style={{ background: 'transparent', border: '1px solid #334155', borderRadius: '6px', color: '#64748b', cursor: 'pointer', padding: '0.6rem 0.75rem', fontSize: '1rem', lineHeight: 1, flexShrink: 0 }}
            title={t('songbuilderTitle')}
          >☰</button>
        </div>

        {/* ── Gecentreerd: play + volume knobs + schakelaar ───────────────────── */}
        <div className="header-center">
          {/* Play/pauze — links van de anak-knop, op volle header-hoogte */}
          <button
            className="hdr-icon-btn hdr-play"
            onClick={() => togglePlay()}
            title={t('playPause')}
            style={{
              height: '68px', minWidth: '56px', flexShrink: 0,
              background: isPlaying ? '#22c55e' : 'transparent',
              color: isPlaying ? '#fff' : '#94a3b8',
              border: `1px solid ${isPlaying ? '#22c55e' : '#475569'}`,
              borderRadius: '10px', cursor: 'pointer', fontSize: '1.6rem',
              display: 'flex', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box',
            }}
          >{isPlaying ? '⏸' : '▶'}</button>
          {/* Track volume knobs A + I — alleen in kendang-modus (kendang speelt niet in vox) */}
          {sampleSet === 'kendang' && ['anak', 'indung'].map(track => {
            const color = track === 'anak' ? 'var(--knob-anak, var(--anak-color))' : 'var(--knob-indung, var(--indung-color))';
            const val = trackVolumes[track];
            const angle = -135 + (val / 2) * 270;
            const r = 14, cx = 18, cy = 18;
            const rad = (a) => (a - 90) * Math.PI / 180;
            const arcX = (a) => cx + r * Math.cos(rad(a));
            const arcY = (a) => cy + r * Math.sin(rad(a));
            const startAngle = -135, endAngle = angle;
            const largeArc = endAngle - startAngle > 180 ? 1 : 0;
            return (
              <div key={track} className="hdr-knob" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1px' }}>
                <svg width="54" height="54" viewBox="0 0 36 36"
                  style={{ cursor: 'ns-resize', touchAction: 'none', filter: `drop-shadow(0 0 5px ${color})` }}
                  title={t('volumeTooltip')(track === 'anak' ? 'Anak' : 'Indung', Math.round(val * 100))}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    const startY = e.clientY, startVal = val;
                    const onMove = (ev) => { const delta = (startY - ev.clientY) / 80; setTrackVolumes(v => ({ ...v, [track]: Math.max(0, Math.min(2, startVal + delta)) })); };
                    const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
                    window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp);
                  }}
                  onDoubleClick={() => setTrackVolumes(v => ({ ...v, [track]: 1.0 }))}
                >
                  <path d={`M${arcX(-135)},${arcY(-135)} A${r},${r} 0 1 1 ${arcX(135)},${arcY(135)}`} fill="none" stroke="#334155" strokeWidth="2.25" strokeLinecap="round" />
                  <path d={`M${arcX(startAngle)},${arcY(startAngle)} A${r},${r} 0 ${largeArc} 1 ${arcX(endAngle)},${arcY(endAngle)}`} fill="none" stroke={color} strokeWidth="2.25" strokeLinecap="round" />
                  <circle cx={cx} cy={cy} r="11.5" fill="#2d3038" opacity="1" />
                  <line x1={cx} y1={cy} x2={cx + 9.5 * Math.cos(rad(angle))} y2={cy + 9.5 * Math.sin(rad(angle))} stroke={color} strokeWidth="2" strokeLinecap="round" />
                </svg>
                <span style={{ fontSize: '0.6rem', color: color, fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase' }}>{track === 'anak' ? 'ANAK' : 'INDUNG'}</span>
              </div>
            );
          })}

          {/* Vox volume knob V — alleen in vox-modus */}
          {sampleSet === 'vox' && (() => {
            const val = voxVolume, color = '#7c3aed';
            const angle = -135 + (val / 2) * 270;
            const r = 14, cx = 18, cy = 18;
            const rad = (a) => (a - 90) * Math.PI / 180;
            const arcX = (a) => cx + r * Math.cos(rad(a));
            const arcY = (a) => cy + r * Math.sin(rad(a));
            const startAngle = -135, endAngle = angle;
            const largeArc = endAngle - startAngle > 180 ? 1 : 0;
            return (
              <div className="hdr-knob" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1px' }}>
                <svg width="54" height="54" viewBox="0 0 36 36"
                  style={{ cursor: 'ns-resize', touchAction: 'none', filter: `drop-shadow(0 0 5px ${color}80)` }}
                  title={t('volumeTooltip')('Vox', Math.round(val * 100))}
                  onPointerDown={(e) => {
                    e.preventDefault();
                    const startY = e.clientY, startVal = val;
                    const onMove = (ev) => { const delta = (startY - ev.clientY) / 80; setVoxVolume(Math.max(0, Math.min(2, startVal + delta))); };
                    const onUp = () => { window.removeEventListener('pointermove', onMove); window.removeEventListener('pointerup', onUp); };
                    window.addEventListener('pointermove', onMove); window.addEventListener('pointerup', onUp);
                  }}
                  onDoubleClick={() => setVoxVolume(1.0)}
                >
                  <path d={`M${arcX(-135)},${arcY(-135)} A${r},${r} 0 1 1 ${arcX(135)},${arcY(135)}`} fill="none" stroke="#334155" strokeWidth="2.25" strokeLinecap="round" />
                  <path d={`M${arcX(startAngle)},${arcY(startAngle)} A${r},${r} 0 ${largeArc} 1 ${arcX(endAngle)},${arcY(endAngle)}`} fill="none" stroke={color} strokeWidth="2.25" strokeLinecap="round" />
                  <circle cx={cx} cy={cy} r="11.5" fill="#2d3038" opacity="1" />
                  <line x1={cx} y1={cy} x2={cx + 9.5 * Math.cos(rad(angle))} y2={cy + 9.5 * Math.sin(rad(angle))} stroke={color} strokeWidth="2" strokeLinecap="round" />
                </svg>
                <span style={{ fontSize: '0.6rem', color: '#7c3aed', letterSpacing: '0.08em', textTransform: 'uppercase' }}>VOX</span>
              </div>
            );
          })()}

          {/* Kendang / Stem-schakelaar — toont het icoon van de actieve set, transparante achtergrond.
              Iconen zijn SVG (KendangIcon/VoiceIcon) en kleuren met de skin mee. */}
          <button
            type="button"
            className="hdr-switch"
            onClick={() => setSampleSet(s => s === 'kendang' ? 'vox' : 'kendang')}
            title={t('switchTooltip')(sampleSet === 'kendang' ? 'Kendang' : 'Vox')}
            aria-label={t('switchTooltip')(sampleSet === 'kendang' ? 'Kendang' : 'Vox')}
            style={{
              width: '64px', height: '64px', flexShrink: 0, padding: 0,
              background: 'transparent', border: 'none', borderRadius: '50%',
              cursor: 'pointer', userSelect: 'none',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          >
            {sampleSet === 'kendang'
              ? <KendangIcon size={50} color={theme === 'classic' ? '#ffffff' : 'var(--accent)'} style={{ transform: 'scaleX(-1)', filter: theme === 'classic' ? 'drop-shadow(0 0 5px rgba(255,255,255,0.45))' : 'drop-shadow(0 0 5px rgba(var(--accent-rgb),0.6))', transition: 'filter 0.25s' }} />
              : <VoiceIcon size={41} color="#a78bfa" style={{ filter: 'drop-shadow(0 0 5px rgba(167,139,250,0.7))', transition: 'filter 0.25s' }} />}
          </button>

          {/* ── BPM — naast de microfoon/stem-schakelaar, op volle bar-hoogte ── */}
          <div className="hdr-bpm" style={{ height: '68px', flexShrink: 0, border: 'none', borderRadius: '10px', display: 'flex', alignItems: 'center', padding: '0 0.6rem', gap: '6px', boxSizing: 'border-box', background: 'transparent' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <button onClick={() => handleBpmChange(1)} style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', padding: 0, fontSize: '0.85rem', lineHeight: 1 }}>▲</button>
              <button onClick={() => handleBpmChange(-1)} style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', padding: 0, fontSize: '0.85rem', lineHeight: 1 }}>▼</button>
            </div>
            {bpmEditing ? (
              <input
                type="number"
                value={bpmInput}
                autoFocus
                onChange={(e) => setBpmInput(e.target.value)}
                onBlur={() => {
                  const val = parseInt(bpmInput, 10);
                  if (!isNaN(val)) handleBpmChange(Math.max(20, Math.min(140, val)) - bpm);
                  setBpmEditing(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                  if (e.key === 'Escape') setBpmEditing(false);
                  e.stopPropagation();
                }}
                style={{ width: '4ch', fontWeight: 'bold', fontSize: '2rem', color: '#fff', background: '#334155', border: '1px solid var(--accent)', borderRadius: '4px', textAlign: 'center', padding: '0.1rem' }}
              />
            ) : (
              <span
                style={{ fontWeight: 'bold', fontSize: '2rem', lineHeight: 1, color: '#94a3b8', touchAction: 'none', userSelect: 'none', cursor: 'ns-resize', minWidth: '2.6ch', textAlign: 'center' }}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  bpmDragRef.current = { startY: e.clientY, moved: false };
                  setBpmAdjusting(true);
                }}
                onPointerMove={(e) => {
                  if (!bpmDragRef.current) return;
                  const delta = bpmDragRef.current.startY - e.clientY;
                  if (Math.abs(delta) >= 5) {
                    bpmDragRef.current.moved = true;
                    handleBpmChange(delta > 0 ? 1 : -1);
                    bpmDragRef.current.startY = e.clientY;
                  }
                }}
                onPointerUp={() => {
                  if (bpmDragRef.current && !bpmDragRef.current.moved) {
                    setBpmInput(String(bpm));
                    setBpmEditing(true);
                  }
                  bpmDragRef.current = null;
                  setBpmAdjusting(false);
                }}
                onPointerCancel={() => { bpmDragRef.current = null; setBpmAdjusting(false); }}
                title={t('bpmDragTooltip')}
              >
                {realtimeBpm !== null
                  ? <span style={{ color: '#d4af37' }}>{realtimeBpm}</span>
                  : idleTempoBpm !== null
                    ? <span style={{ color: '#d4af37' }}>{idleTempoBpm}</span>
                    : bpm}
              </span>
            )}
            <span style={{ fontSize: '0.6rem', color: '#64748b', letterSpacing: '0.05em', textTransform: 'uppercase', alignSelf: 'flex-end', paddingBottom: '0.5rem' }}>bpm</span>
          </div>
        </div>

        <div className="global-controls" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>

          {/* ── Practice Mode lock (Full) / Unlock-Full upsell (Performance) ── */}
          {!canEdit ? (
            <button
              className="practice-mode-btn hdr-icon-btn"
              onClick={handleUpsell}
              title={t('editFullVersionTooltip')}
              style={{
                background: 'rgba(212,175,55,0.15)', color: '#d4af37',
                border: '1px solid #d4af37', borderRadius: '6px',
                padding: '0.55rem 0.7rem', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 0,
              }}
            >
              {/* Gesloten hangslot = Full-only */}
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" xmlns="http://www.w3.org/2000/svg">
                <rect x="3.5" y="8" width="11" height="7.5" rx="1.5" stroke="currentColor" strokeWidth="1.6" />
                <path d="M6 8V5.5a3 3 0 0 1 6 0V8" stroke="currentColor" strokeWidth="1.6" />
              </svg>
            </button>
          ) : (
          <button
            className={`practice-mode-btn hdr-icon-btn${isPulsing ? ' pulsing' : ''}`}
            onClick={() => {
              // Verlaten van edit-mode → eerst nog niet-opgeslagen edits flushen,
              // want vanaf nu (practice mode) wordt opslaan geblokkeerd.
              if (!isLocked) flushAutoSave();
              setIsLocked(l => {
                const next = !l;
                if (next) {
                  // Show a one-time hint when first entering practice mode.
                  if (localStorage.getItem('kendangPracticeTipSeen') !== 'yes') {
                    showToast(t('practiceModeToast'));
                    localStorage.setItem('kendangPracticeTipSeen', 'yes');
                  }
                }
                return next;
              });
              setIsPulsing(true);
            }}
            onAnimationEnd={() => setIsPulsing(false)}
            style={{
              // Goud = oefenmodus, rood = edit-modus. De gong is het enige
              // plekje in de kop waar je die stand in één oogopslag ziet.
              background: isLocked ? 'rgba(212,175,55,0.15)' : 'rgba(239,68,68,0.15)',
              color: isLocked ? '#d4af37' : '#ef4444',
              border: `1px solid ${isLocked ? '#d4af37' : '#ef4444'}`,
              borderRadius: '6px', padding: '0.55rem 0.7rem', cursor: 'pointer',
              boxShadow: isLocked ? '0 0 8px rgba(212,175,55,0.4)' : '0 0 8px rgba(239,68,68,0.35)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 0,
            }}
            title={isLocked ? t('practiceModeOnTooltip') : t('enterPracticeMode')}
          >
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none" xmlns="http://www.w3.org/2000/svg"
              style={{ filter: isLocked ? 'drop-shadow(0 0 5px rgba(255,215,0,0.6))' : 'drop-shadow(0 0 5px rgba(239,68,68,0.5))', transition: 'filter 0.25s' }}>
              <circle cx="9" cy="9" r="6.5" stroke="currentColor" strokeWidth={2.5} />
              <circle cx="9" cy="9" r="2.5" fill="currentColor" />
            </svg>
          </button>
          )}

          {/* ── Tempo toggle — in beide standen, zodat de stand niet verspringt ── */}
          <button
            className="hdr-icon-btn"
            onClick={handleToggleAllTempoEnabled}
            disabled={!hasTempoNodes}
            style={{
              background: tempoAutomationOn ? 'rgba(212,175,55,0.15)' : 'transparent',
              color: tempoAutomationOn ? '#d4af37' : (hasTempoNodes ? '#888888' : '#475569'),
              border: `1px solid ${tempoAutomationOn ? '#d4af37' : (hasTempoNodes ? '#475569' : '#334155')}`,
              borderRadius: '6px', padding: '0.4rem 0.6rem',
              cursor: hasTempoNodes ? 'pointer' : 'default',
              fontSize: '0.65rem', fontWeight: 'bold', letterSpacing: '0.03em',
              boxShadow: tempoAutomationOn ? '0 0 6px rgba(212,175,55,0.3)' : 'none',
            }}
            title={!hasTempoNodes ? t('tempoNoNodesTooltip') : tempoAutomationOn ? t('tempoAutomationOffTooltip') : t('tempoAutomationOnTooltip')}
          >{tempoAutomationOn ? '♩ TEMPO' : '♩ GLOBAL'}</button>

          {/* ── Tools dropdown: Scan / PDF / Handleiding ─────────────────── */}
          <div style={{ position: 'relative' }}>
            <button
              className="hdr-icon-btn"
              onClick={() => setShowToolsMenu(v => !v)}
              style={{ background: showToolsMenu ? '#334155' : 'transparent', color: '#e2e8f0', padding: '0.6rem 0.9rem', borderRadius: '6px', border: '1px solid var(--border-focus)', cursor: 'pointer', fontWeight: 'bold', fontSize: '1rem' }}
              title={t('toolsMenu')}
            >⋯</button>

            {showToolsMenu && (
              <>
                {/* overlay to close on outside click */}
                <div onClick={() => setShowToolsMenu(false)} style={{ position: 'fixed', inset: 0, zIndex: 190 }} />
                <div style={{
                  position: 'fixed', top: 'auto', right: '0.5rem', zIndex: 200,
                  background: 'var(--panel-bg)', border: '1px solid #2b3650', borderRadius: '10px',
                  padding: '0.75rem', minWidth: '220px', maxWidth: '92vw',
                  maxHeight: 'calc(100vh - 80px)', overflowY: 'auto',
                  boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
                  display: 'flex', flexDirection: 'column', gap: '0.4rem',
                }}>
                  {/* Weergave / Skin — gevuld vanuit de skin-registry (src/context/skins.js) */}
                  <div style={{ color: '#94a3b8', fontSize: '0.7rem', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '0.2rem' }}>{t('skinLabel')}</div>
                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                    {skins.map(s => {
                      const active = theme === s.id;
                      return (
                        <button
                          key={s.id}
                          onClick={() => setTheme(s.id)}
                          style={{
                            flex: '1 1 auto',
                            background: active ? 'var(--accent)' : 'transparent',
                            color: active ? '#fff' : 'var(--accent)',
                            border: '1px solid var(--accent)',
                            borderRadius: '6px',
                            padding: '0.35rem 0.5rem',
                            fontSize: '0.78rem',
                            fontWeight: 600,
                            cursor: 'pointer',
                            boxShadow: active ? '0 0 8px rgba(var(--accent-rgb),0.5)' : 'none',
                            whiteSpace: 'nowrap',
                          }}
                        >{s.labelKey ? t(s.labelKey) : s.label}</button>
                      );
                    })}
                  </div>

                  <div style={{ height: '1px', background: '#334155', margin: '0.3rem 0' }} />

                  {/* Cursor-sync — op de telefoon zit de sync-slider hier i.p.v. in
                      de krappe header (class hdr-sync-menu: alleen op telefoon zichtbaar). */}
                  <div className="hdr-sync-menu" style={{ flexDirection: 'column', gap: '0.4rem' }}>
                    <div style={{ color: '#94a3b8', fontSize: '0.7rem', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '0.08em' }}>{t('cursorSyncOffsetTitle')}</div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                      <input
                        type="range" min="-3000" max="500" step="25" value={cursorOffsetMs}
                        onChange={e => setCursorOffsetMs(parseInt(e.target.value, 10))}
                        style={{ flex: 1, minWidth: 0, accentColor: '#f59e0b' }}
                        title={`${t('cursorSyncOffsetTitle')}: ${cursorOffsetMs} ms`}
                      />
                      <span style={{ color: '#f59e0b', fontSize: '0.75rem', whiteSpace: 'nowrap', minWidth: '5ch', textAlign: 'right' }}>{cursorOffsetMs} ms</span>
                      <button
                        onClick={() => setCursorOffsetMs(0)}
                        disabled={cursorOffsetMs === 0}
                        title={t('resetSyncOffset')}
                        style={{ background: 'transparent', border: 'none', color: cursorOffsetMs === 0 ? '#1e3a5f' : '#64748b', cursor: cursorOffsetMs === 0 ? 'default' : 'pointer', fontSize: '0.95rem', padding: 0, lineHeight: 1, flexShrink: 0 }}
                      >↺</button>
                    </div>
                  </div>
                  <div className="hdr-sync-menu" style={{ height: '1px', background: '#334155', margin: '0.3rem 0' }} />

                  {/* PDF */}
                  <div style={{ color: '#94a3b8', fontSize: '0.7rem', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '0.2rem' }}>{t('pdfSection')}</div>
                  <button
                    onClick={() => { exportSequencerToPDF(song, songName, { ...pdfSettings, notationPack }); setShowToolsMenu(false); }}
                    style={{ background: '#0f172a', color: '#e2e8f0', border: '1px solid #334155', borderRadius: '6px', padding: '0.5rem 0.8rem', textAlign: 'left', cursor: 'pointer', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}
                  ><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>{t('exportPdf')}</button>
                  <button
                    onClick={() => setShowPdfSettings(v => !v)}
                    style={{ background: '#0f172a', color: '#94a3b8', border: '1px solid #334155', borderRadius: '6px', padding: '0.5rem 0.8rem', textAlign: 'left', cursor: 'pointer', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}
                  ><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="8" cy="6" r="2"/><circle cx="16" cy="12" r="2"/><circle cx="9" cy="18" r="2"/></svg>{t('pdfLayoutSettings')}</button>

                  {showPdfSettings && (
                    <div style={{ background: '#0f172a', border: '1px solid #334155', borderRadius: '6px', padding: '0.7rem', fontSize: '0.8rem', color: '#e2e8f0' }}>
                      {/* Telmarkering: aan/uit in plaats van een getal, dus een eigen
                          regel boven de nummerieke velden. */}
                      <label style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', marginBottom: '0.6rem', cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={pdfSettings.beatShading === true}
                          onChange={e => {
                            const next = { ...pdfSettings, beatShading: e.target.checked };
                            setPdfSettings(next);
                            localStorage.setItem('pdfSettings', JSON.stringify(next));
                          }}
                          style={{ marginTop: '2px', flexShrink: 0 }}
                        />
                        <span style={{ flex: 1 }}>
                          {t('beatShading')}
                          <span style={{ display: 'block', color: '#64748b', fontSize: '0.7rem', lineHeight: 1.3, marginTop: '1px' }}>{t('beatShadingHint')}</span>
                        </span>
                      </label>
                      <div style={{ height: '1px', background: '#334155', margin: '0 0 0.6rem' }} />

                      {/* Uitklapper voor de fijnafstelling. Het driehoekje draait
                          een kwartslag als het open staat. */}
                      <button
                        onClick={() => setShowPdfLayout(v => !v)}
                        aria-expanded={showPdfLayout}
                        style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', width: '100%', background: 'none', border: 'none', padding: '0 0 0.4rem', color: '#94a3b8', cursor: 'pointer', fontSize: '0.8rem', textAlign: 'left' }}
                      >
                        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"
                             style={{ flexShrink: 0, transform: showPdfLayout ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s' }}>
                          <path d="M2 1 L8 5 L2 9 Z" fill="currentColor" />
                        </svg>
                        {t('pdfLayout')}
                      </button>

                      {showPdfLayout && [
                        { key: 'beamTop1',        labelKey: 'beamTop1' },
                        { key: 'beamTop2',        labelKey: 'beamTop2' },
                        { key: 'beamBottom1',     labelKey: 'beamBottom1' },
                        { key: 'beamBottom2',     labelKey: 'beamBottom2' },
                      ].map(({ key, labelKey }) => {
                        const label = t(labelKey);
                        return (
                        <div key={key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.4rem', gap: '0.5rem' }}>
                          <span style={{ flex: 1 }}>{label}</span>
                          <input
                            type="number"
                            value={pdfSettings[key]}
                            onChange={e => {
                              const val = parseInt(e.target.value, 10);
                              if (isNaN(val)) return;
                              const next = { ...pdfSettings, [key]: val };
                              setPdfSettings(next);
                              localStorage.setItem('pdfSettings', JSON.stringify(next));
                            }}
                            style={{ width: '60px', padding: '2px 4px', borderRadius: '4px', border: '1px solid #475569', background: '#1e293b', color: '#e2e8f0', textAlign: 'right' }}
                          />
                        </div>
                      );
                      })}
                      <button
                        onClick={() => { setPdfSettings({ ...DEFAULT_PDF_SETTINGS }); localStorage.setItem('pdfSettings', JSON.stringify(DEFAULT_PDF_SETTINGS)); }}
                        style={{ marginTop: '0.3rem', width: '100%', padding: '0.3rem', background: '#334155', border: 'none', borderRadius: '4px', color: '#e2e8f0', cursor: 'pointer', fontSize: '0.75rem' }}
                      ><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-2px', marginRight: '5px' }}><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>{t('restoreDefaults')}</button>
                    </div>
                  )}

                  <div style={{ height: '1px', background: '#334155', margin: '0.3rem 0' }} />

                  {/* Manual */}
                  <button
                    onClick={() => { setShowManual(true); setShowToolsMenu(false); }}
                    style={{ background: '#0f172a', color: '#e2e8f0', border: '1px solid #334155', borderRadius: '6px', padding: '0.5rem 0.8rem', textAlign: 'left', cursor: 'pointer', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}
                  ><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>{t('manual')}</button>

                  <div style={{ height: '1px', background: '#334155', margin: '0.3rem 0' }} />
                  <div style={{ color: '#94a3b8', fontSize: '0.7rem', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '0.2rem' }}>{t('languageLabel')}</div>
                  <div style={{ display: 'flex', gap: '0.4rem' }}>
                    {LANGUAGES.map(lang => (
                      <button key={lang.code} onClick={() => setLanguage(lang.code)} style={{ flex: 1, background: language === lang.code ? 'var(--accent)' : 'transparent', color: language === lang.code ? '#fff' : 'var(--accent)', border: '1px solid var(--accent)', borderRadius: '6px', padding: '0.35rem 0.4rem', fontSize: '0.75rem', fontWeight: 600, cursor: 'pointer', boxShadow: language === lang.code ? '0 0 8px rgba(var(--accent-rgb), 0.5)' : 'none', transition: 'background 0.15s, color 0.15s' }}>{lang.label}</button>
                    ))}
                  </div>

                  {user && (
                    <>
                      <div style={{ height: '1px', background: '#334155', margin: '0.3rem 0' }} />
                      <div style={{ color: '#94a3b8', fontSize: '0.7rem', fontWeight: 'bold', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: '0.2rem' }}>{t('accountLabel')}</div>
                      <div style={{ color: '#cbd5e1', fontSize: '0.75rem', marginBottom: '0.2rem', wordBreak: 'break-all' }}>{user.email}</div>
                      <div style={{ color: isOnline ? '#22c55e' : '#f87171', fontSize: '0.7rem', marginBottom: '0.3rem' }}>
                        ● {isOnline ? t('online') : t('offlineCache')}
                      </div>
                      <a href={`/privacy.html#${language}`} target="_blank" rel="noreferrer" style={{ color: '#94a3b8', fontSize: '0.75rem', marginBottom: '0.3rem' }}>{t('privacyLink')}</a>
                      {!changePasswordOpen ? (
                        <button
                          onClick={() => setChangePasswordOpen(true)}
                          style={{ background: '#0f172a', color: '#e2e8f0', border: '1px solid #334155', borderRadius: '6px', padding: '0.5rem 0.8rem', textAlign: 'left', cursor: 'pointer', fontSize: '0.85rem' }}
                        >{t('changePwBtn')}</button>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                          <input
                            type="password"
                            autoComplete="new-password"
                            placeholder={t('newPwPlaceholder')}
                            value={changePasswordValue}
                            onChange={(e) => setChangePasswordValue(e.target.value)}
                            style={{ background: '#0f172a', color: '#e2e8f0', border: '1px solid #475569', borderRadius: '4px', padding: '0.4rem 0.6rem', fontSize: '0.8rem' }}
                          />
                          <input
                            type="password"
                            autoComplete="new-password"
                            placeholder={t('repeatPwPlaceholder')}
                            value={changePasswordValue2}
                            onChange={(e) => setChangePasswordValue2(e.target.value)}
                            style={{ background: '#0f172a', color: '#e2e8f0', border: '1px solid #475569', borderRadius: '4px', padding: '0.4rem 0.6rem', fontSize: '0.8rem' }}
                          />
                          <div style={{ display: 'flex', gap: '0.3rem' }}>
                            <button
                              disabled={changePasswordBusy || changePasswordValue.length < 6 || changePasswordValue !== changePasswordValue2}
                              onClick={async () => {
                                setChangePasswordBusy(true);
                                try {
                                  const { error } = await setNewPassword(changePasswordValue);
                                  if (error) throw error;
                                  showToast(t('pwChangedToast'));
                                  setChangePasswordOpen(false);
                                  setChangePasswordValue('');
                                  setChangePasswordValue2('');
                                } catch (err) {
                                  alert(err?.message ?? t('pwChangeFailed'));
                                } finally {
                                  setChangePasswordBusy(false);
                                }
                              }}
                              style={{
                                flex: 1,
                                background: changePasswordValue.length >= 6 && changePasswordValue === changePasswordValue2 ? '#1d4ed8' : '#1e293b',
                                color: changePasswordValue.length >= 6 && changePasswordValue === changePasswordValue2 ? '#fff' : '#475569',
                                border: 'none', borderRadius: '4px', padding: '0.4rem', fontSize: '0.8rem',
                                cursor: changePasswordValue.length >= 6 && changePasswordValue === changePasswordValue2 ? 'pointer' : 'default',
                              }}
                            >{changePasswordBusy ? '…' : t('saveBtn')}</button>
                            <button
                              onClick={() => { setChangePasswordOpen(false); setChangePasswordValue(''); setChangePasswordValue2(''); }}
                              style={{ background: 'transparent', color: '#94a3b8', border: '1px solid #475569', borderRadius: '4px', padding: '0.4rem 0.6rem', fontSize: '0.8rem', cursor: 'pointer' }}
                            >{t('cancelBtn')}</button>
                          </div>
                          {changePasswordValue.length > 0 && changePasswordValue.length < 6 && (
                            <div style={{ color: '#f87171', fontSize: '0.7rem' }}>{t('minSixChars')}</div>
                          )}
                          {changePasswordValue2.length > 0 && changePasswordValue !== changePasswordValue2 && (
                            <div style={{ color: '#f87171', fontSize: '0.7rem' }}>{t('pwMismatch')}</div>
                          )}
                        </div>
                      )}
                      <button
                        onClick={() => { signOut(); setShowToolsMenu(false); }}
                        style={{ background: '#0f172a', color: '#f87171', border: '1px solid #334155', borderRadius: '6px', padding: '0.5rem 0.8rem', textAlign: 'left', cursor: 'pointer', fontSize: '0.85rem' }}
                      >{t('logoutBtn')}</button>
                    </>
                  )}
                </div>
              </>
            )}
          </div>

          {/* Cursor sync offset — in de header op desktop/tablet; op de telefoon
              verhuist deze naar het ⋯-menu (class hdr-sync wordt daar verborgen). */}
          <div className="hdr-sync" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '2px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
              <span style={{ color: '#f59e0b', fontSize: '0.6rem', whiteSpace: 'nowrap' }}>⏱ {cursorOffsetMs} ms</span>
              <button
                onClick={() => setCursorOffsetMs(0)}
                disabled={cursorOffsetMs === 0}
                title={t('resetSyncOffset')}
                style={{ background: 'transparent', border: 'none', color: cursorOffsetMs === 0 ? '#1e3a5f' : '#64748b', cursor: cursorOffsetMs === 0 ? 'default' : 'pointer', fontSize: '0.85rem', padding: 0, lineHeight: 1 }}
              >↺</button>
            </div>
            <input
              type="range" min="-3000" max="500" step="25" value={cursorOffsetMs}
              onChange={e => setCursorOffsetMs(parseInt(e.target.value, 10))}
              style={{ width: '90px', accentColor: '#f59e0b' }}
              title={`${t('cursorSyncOffsetTitle')}: ${cursorOffsetMs} ms`}
            />
          </div>

          {/* Import Library — mapkeuze dialoog */}
          {pendingImport && (
            <div
              onClick={() => { setPendingImport(null); setImportFolderName(''); }}
              style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{ background: 'var(--panel-bg)', border: '1px solid #2b3650', borderRadius: '12px', padding: '1.5rem', width: '340px', display: 'flex', flexDirection: 'column', gap: '1rem' }}
              >
                <div style={{ margin: '-1.5rem -1.5rem 0', padding: '0.7rem 1.1rem', background: 'var(--header-bg)', borderBottom: '1px solid #2b3650', borderRadius: '11px 11px 0 0', boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.07)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.9, color: '#f1f5f9' }}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  <span style={{ fontSize: '0.95rem', color: '#f1f5f9', fontWeight: 400, letterSpacing: '0.01em' }}>{t('importLibraryTitle')(pendingImport.songs.length)}</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                  <label style={{ color: '#94a3b8', fontSize: '0.8rem' }}>
                    {t('importIntoFolderLabel')}
                  </label>
                  <input
                    type="text"
                    value={importFolderName}
                    onChange={(e) => setImportFolderName(e.target.value)}
                    placeholder={t('importFolderPlaceholder')}
                    autoFocus
                    style={{ background: '#0f172a', color: '#e2e8f0', border: '1px solid #475569', borderRadius: '6px', padding: '0.5rem 0.75rem', fontSize: '0.85rem' }}
                  />
                </div>
                <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
                  <button
                    onClick={() => { setPendingImport(null); setImportFolderName(''); }}
                    style={{ background: 'transparent', border: '1px solid #475569', borderRadius: '6px', color: '#94a3b8', padding: '0.4rem 0.9rem', cursor: 'pointer', fontSize: '0.85rem' }}
                  >{t('cancelBtn')}</button>
                  <button
                    onClick={() => confirmImportLibrary(importFolderName.trim() || null)}
                    style={{ background: '#3b82f6', border: 'none', borderRadius: '6px', color: '#fff', padding: '0.4rem 0.9rem', cursor: 'pointer', fontSize: '0.85rem', fontWeight: 'bold' }}
                  >{t('importBtn')}</button>
                </div>
              </div>
            </div>
          )}

          {/* Move song to folder dialog */}
          {moveSongTarget && (() => {
            const existingFolders = Array.from(new Set(savedSongs.map(s => s.folder || 'Algemeen'))).sort();
            return (
              <div
                onClick={() => { setMoveSongTarget(null); setMoveSongFolderInput(''); }}
                style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1200, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  style={{ background: 'var(--panel-bg)', border: '1px solid #2b3650', borderRadius: '12px', padding: '1.5rem', width: '340px', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}
                >
                  <div style={{ margin: '-1.5rem -1.5rem 0', padding: '0.7rem 1.1rem', background: 'var(--header-bg)', borderBottom: '1px solid #2b3650', borderRadius: '11px 11px 0 0', boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.07)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.9, color: '#f1f5f9' }}><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>
                    <span style={{ fontSize: '0.95rem', color: '#f1f5f9', fontWeight: 400, letterSpacing: '0.01em' }}>{t('moveSongTitle')(moveSongTarget.name)}</span>
                  </div>
                  <div style={{ color: '#94a3b8', fontSize: '0.8rem' }}>
                    {t('currentFolderLabel')} <strong>{moveSongTarget.folder}</strong>
                  </div>
                  <div style={{ color: '#94a3b8', fontSize: '0.75rem', marginBottom: '-0.4rem' }}>
                    {t('existingFoldersLabel')}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem', maxHeight: '180px', overflowY: 'auto' }}>
                    {existingFolders.map(f => (
                      <button
                        key={f}
                        onClick={() => handleMoveSongToFolder(moveSongTarget, f)}
                        disabled={f === moveSongTarget.folder}
                        style={{
                          textAlign: 'left',
                          background: f === moveSongTarget.folder ? '#0f172a' : '#0f172a',
                          color: f === moveSongTarget.folder ? '#475569' : '#e2e8f0',
                          border: '1px solid #334155',
                          borderRadius: '6px',
                          padding: '0.45rem 0.75rem',
                          fontSize: '0.85rem',
                          cursor: f === moveSongTarget.folder ? 'default' : 'pointer',
                        }}
                      >
                        📁 {f}{f === moveSongTarget.folder ? `  ${t('currentFolderTag')}` : ''}
                      </button>
                    ))}
                  </div>
                  <div style={{ color: '#94a3b8', fontSize: '0.75rem', marginBottom: '-0.4rem' }}>
                    {t('orNewFolderLabel')}
                  </div>
                  <input
                    type="text"
                    value={moveSongFolderInput}
                    onChange={(e) => setMoveSongFolderInput(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' && moveSongFolderInput.trim()) handleMoveSongToFolder(moveSongTarget, moveSongFolderInput); }}
                    placeholder={t('moveFolderPlaceholder')}
                    style={{ background: '#0f172a', color: '#e2e8f0', border: '1px solid #475569', borderRadius: '6px', padding: '0.5rem 0.75rem', fontSize: '0.85rem' }}
                  />
                  <div style={{ display: 'flex', gap: '0.5rem', justifyContent: 'flex-end' }}>
                    <button
                      onClick={() => { setMoveSongTarget(null); setMoveSongFolderInput(''); }}
                      style={{ background: 'transparent', border: '1px solid #475569', borderRadius: '6px', color: '#94a3b8', padding: '0.4rem 0.9rem', cursor: 'pointer', fontSize: '0.85rem' }}
                    >{t('cancelBtn')}</button>
                    <button
                      onClick={() => handleMoveSongToFolder(moveSongTarget, moveSongFolderInput)}
                      disabled={!moveSongFolderInput.trim()}
                      style={{
                        background: moveSongFolderInput.trim() ? '#3b82f6' : '#1e293b',
                        color: moveSongFolderInput.trim() ? '#fff' : '#475569',
                        border: 'none', borderRadius: '6px',
                        padding: '0.4rem 0.9rem',
                        cursor: moveSongFolderInput.trim() ? 'pointer' : 'default',
                        fontSize: '0.85rem', fontWeight: 'bold',
                      }}
                    >{t('moveBtn')}</button>
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Song Library Modal */}
          {showSongLibrary && (
            <div
              onClick={() => { setShowSongLibrary(false); setExportSelection(new Set()); setTemplateSelection(new Set()); }}
              style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{ background: 'var(--panel-bg)', border: '1px solid #2b3650', borderRadius: '16px', padding: '1.5rem', width: '560px', maxWidth: 'calc(100vw - 2rem)', maxHeight: '82dvh', display: 'flex', flexDirection: 'column', gap: '1rem', boxShadow: '0 24px 64px rgba(0,0,0,0.55)' }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '-1.5rem -1.5rem 0', padding: '0.85rem 1.5rem', background: 'var(--header-bg)', borderRadius: '16px 16px 0 0', borderBottom: '1px solid #2b3650', boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.07)' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', fontWeight: 400, fontSize: '1.25rem', letterSpacing: '0.01em', color: '#f1f5f9' }}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><ellipse cx="12" cy="5.5" rx="8" ry="3"/><circle cx="12" cy="5.5" r="1.2" fill="currentColor" stroke="none"/><path d="M4 10c0 1.66 3.58 3 8 3s8-1.34 8-3"/><path d="M4 14c0 1.66 3.58 3 8 3s8-1.34 8-3"/><path d="M4 18c0 1.66 3.58 3 8 3s8-1.34 8-3"/></svg>{t('songLibraryTitle')}</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                    <button
                      onClick={handleExportSelection}
                      disabled={exportSelection.size === 0}
                      style={{
                        background: 'transparent',
                        color: exportSelection.size > 0 ? '#fbbf24' : '#94a3b8',
                        border: `1px solid ${exportSelection.size > 0 ? 'rgba(251,191,36,0.45)' : '#3a3d45'}`,
                        borderRadius: '6px', padding: '0.4rem 0.8rem', fontSize: '0.78rem', fontWeight: 600,
                        cursor: exportSelection.size > 0 ? 'pointer' : 'default', whiteSpace: 'nowrap',
                      }}
                      title={t('exportSelectedTooltip')}
                    ><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-2px', marginRight: '5px' }}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>{t('exportLabel')} ({exportSelection.size})</button>
                    <label style={{ background: 'transparent', color: '#34d399', border: '1px solid rgba(52,211,153,0.4)', borderRadius: '6px', padding: '0.4rem 0.8rem', fontSize: '0.78rem', fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-2px', marginRight: '5px' }}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>{t('importLabel')}
                      <input type="file" accept=".kendang,.kendang-lib" style={{ display: 'none' }} onChange={handleImport} />
                    </label>
                    <button
                      onClick={handleDeleteSelection}
                      disabled={deleteCount === 0}
                      style={{
                        background: 'transparent',
                        color: deleteCount > 0 ? '#ef4444' : '#94a3b8',
                        border: `1px solid ${deleteCount > 0 ? 'rgba(239,68,68,0.45)' : '#3a3d45'}`,
                        borderRadius: '6px', padding: '0.4rem 0.8rem', fontSize: '0.78rem', fontWeight: 600,
                        cursor: deleteCount > 0 ? 'pointer' : 'default', whiteSpace: 'nowrap',
                      }}
                      title={t('deleteSelectedTooltip')}
                    ><TrashIcon size={13} style={{ verticalAlign: '-2px', marginRight: '5px' }} />{t('deleteBtn')} ({deleteCount})</button>
                    <button onClick={() => { setShowSongLibrary(false); setExportSelection(new Set()); setTemplateSelection(new Set()); }} style={{ background: 'none', border: 'none', color: '#94a3b8', fontSize: '1.2rem', cursor: 'pointer' }}>✕</button>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                  <input
                    type="text"
                    value={songSearchQuery}
                    onChange={(e) => setSongSearchQuery(e.target.value)}
                    placeholder={t('searchPlaceholder')}
                    style={{ flex: 1, background: '#0f172a', color: '#e2e8f0', border: '1px solid #334155', borderRadius: '6px', padding: '0.5rem 0.75rem', fontSize: '0.85rem' }}
                  />
                  <select
                    value={librarySort}
                    onChange={(e) => setLibrarySort(e.target.value)}
                    style={{ background: '#0f172a', color: '#cbd5e1', border: '1px solid #334155', borderRadius: '6px', padding: '0.5rem 0.5rem', fontSize: '0.78rem', cursor: 'pointer' }}
                    title={t('sortTooltip')}
                  >
                    <option value="name">{t('sortNameAZ')}</option>
                    <option value="recent">{t('sortRecent')}</option>
                  </select>
                </div>
                <div
                  onClick={() => { setExportSelection(new Set()); setTemplateSelection(new Set()); }}
                  style={{ overflowY: 'auto', flex: 1, display: 'flex', flexDirection: 'column', gap: '1px' }}
                >
                  {/* Templates folder — from database, readable by all, writable by admin */}
                  {(() => {
                    const q = songSearchQuery.toLowerCase();
                    const matches = dbTemplates.filter(p =>
                      !q || p.name.toLowerCase().includes(q) || (p.category || '').toLowerCase().includes(q)
                    );
                    if (q && matches.length === 0) return null;
                    const rootFolder = '__TEMPLATES__';
                    const rootCollapsed = collapsedFolders.has(rootFolder);

                    // Group templates by category — categorie wordt gerenderd
                    // als sub-folder zodat een grote bibliotheek overzichtelijk blijft.
                    const byCategory = matches.reduce((acc, t) => {
                      const c = t.category || 'Algemeen';
                      if (!acc[c]) acc[c] = [];
                      acc[c].push(t);
                      return acc;
                    }, {});
                    Object.values(byCategory).forEach(arr => arr.sort((a, b) => a.name.localeCompare(b.name)));
                    const categories = Object.keys(byCategory).sort();

                    return (
                      <div>
                        <div onClick={(e) => e.stopPropagation()} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.25rem 0', borderBottom: '1px solid #2b3650', marginBottom: '0.25rem' }}>
                          <button
                            onClick={() => toggleFolderCollapsed(rootFolder)}
                            style={{ background: 'none', border: 'none', color: '#cbd5e1', cursor: 'pointer', padding: '0 0.15rem', lineHeight: 1, display: 'flex', alignItems: 'center', gap: '0.3rem' }}
                            title={rootCollapsed ? t('expandFolder') : t('collapseFolder')}
                          ><ChevronIcon collapsed={rootCollapsed} color="#ffffff" /></button>
                          <span
                            onClick={() => { if (isAdmin) toggleTemplateGroup(matches); else toggleFolderCollapsed(rootFolder); }}
                            title={isAdmin ? t('clickToSelectFolder') : undefined}
                            style={{ flex: 1, color: '#ffffff', fontSize: '0.75rem', fontWeight: 400, textTransform: 'uppercase', letterSpacing: '0.08em', cursor: 'pointer' }}
                          >{t('templatesFolder')} <span style={{ color: '#64748b', fontWeight: 'normal' }}>({matches.length})</span></span>
                        </div>
                        {!rootCollapsed && (matches.length === 0 ? (
                          <div style={{ color: '#64748b', fontSize: '0.75rem', fontStyle: 'italic', padding: '0.4rem 0.5rem' }}>
                            {t('noTemplatesYet')}
                          </div>
                        ) : categories.map(cat => {
                          const subKey = `__TEMPLATES__/${cat}`;
                          const subCollapsed = collapsedFolders.has(subKey);
                          const items = byCategory[cat];
                          return (
                            <div key={cat} style={{ marginLeft: '0.5rem', marginBottom: '0.25rem' }}>
                              <div onClick={(e) => e.stopPropagation()} style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', padding: '0.15rem 0', borderBottom: 'none', marginBottom: '0.15rem' }}>
                                <button
                                  onClick={() => toggleFolderCollapsed(subKey)}
                                  style={{ background: 'none', border: 'none', color: '#cbd5e1', cursor: 'pointer', padding: '0 0.1rem', lineHeight: 1, display: 'flex', alignItems: 'center', gap: '0.25rem' }}
                                  title={subCollapsed ? t('expandFolder') : t('collapseFolder')}
                                ><ChevronIcon collapsed={subCollapsed} color="#ffffff" size={8} /></button>
                                <span
                                  onClick={() => { if (isAdmin) toggleTemplateGroup(items); else toggleFolderCollapsed(subKey); }}
                                  title={isAdmin ? t('clickToSelectFolder') : undefined}
                                  style={{ flex: 1, color: '#ffffff', fontSize: '0.75rem', fontWeight: 400, textTransform: 'uppercase', letterSpacing: '0.08em', cursor: 'pointer' }}
                                >{cat} <span style={{ color: '#64748b', fontWeight: 'normal' }}>({items.length})</span></span>
                              </div>
                              {!subCollapsed && items.map((tpl, ri) => (
                                <div
                                  key={tpl.id}
                                  className={isAdmin ? 'lib-row' : undefined}
                                  onClick={isAdmin ? ((e) => { e.stopPropagation(); pickTemplate(tpl.id); }) : undefined}
                                  style={{
                                    display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.26rem 0.5rem 0.26rem 1rem',
                                    background: templateSelection.has(tpl.id) ? 'rgba(251,191,36,0.18)' : (ri % 2 ? 'rgba(255,255,255,0.035)' : 'transparent'),
                                    borderLeft: `3px solid ${templateSelection.has(tpl.id) ? '#fbbf24' : 'transparent'}`,
                                    cursor: isAdmin ? 'pointer' : 'default', userSelect: 'none',
                                  }}
                                >
                                  <span
                                    onDoubleClick={async () => {
                                      setShowSongLibrary(false);
                                      await handleUseTemplate(tpl, tpl.name, tpl.category || 'Templates');
                                      showToast(t('templateLoadedToast')(tpl.name));
                                    }}
                                    title={t('doubleClickToLoad')}
                                    style={{ flex: 1, color: '#fcd34d', fontSize: '0.85rem', fontWeight: 300, cursor: 'pointer' }}
                                  >{tpl.name}</span>
                                </div>
                              ))}
                            </div>
                          );
                        }))}
                      </div>
                    );
                  })()}

                  {(() => {
                    const q = songSearchQuery.toLowerCase();
                    const filtered = savedSongs.filter(s =>
                      s.name.toLowerCase().includes(q) || (s.folder || 'Algemeen').toLowerCase().includes(q)
                    );
                    const byFolder = filtered.reduce((acc, s) => {
                      const f = s.folder || 'Algemeen';
                      if (!acc[f]) acc[f] = [];
                      acc[f].push(s);
                      return acc;
                    }, {});
                    // Sort songs within each folder according to the chosen order.
                    const sortFn = librarySort === 'recent'
                      ? (a, b) => (b.updated_at || '').localeCompare(a.updated_at || '')
                      : (a, b) => a.name.localeCompare(b.name);
                    Object.values(byFolder).forEach(arr => arr.sort(sortFn));
                    // When sorting by recent, also reorder the folder list itself by the
                    // newest song each folder contains. Otherwise stay alphabetical.
                    let folders;
                    if (librarySort === 'recent') {
                      const folderRecency = (f) => byFolder[f][0]?.updated_at || '';
                      folders = Object.keys(byFolder).sort((a, b) => folderRecency(b).localeCompare(folderRecency(a)));
                    } else {
                      folders = Object.keys(byFolder).sort();
                    }
                    // Volgorde zoals ze op het scherm staan — nodig om met shift een reeks te pakken.
                    const visibleSongIds = folders.flatMap(f => byFolder[f].map(s => s.id));
                    // Eigen songs hangen onder één hoofdmap, net als de templates erboven.
                    const mySongsCollapsed = collapsedFolders.has('__MYSONGS__');
                    return (
                      <div>
                        <div onClick={(e) => e.stopPropagation()} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.25rem 0', borderBottom: '1px solid #2b3650', marginBottom: '0.25rem' }}>
                          <button
                            onClick={() => toggleFolderCollapsed('__MYSONGS__')}
                            style={{ background: 'none', border: 'none', color: '#ffffff', cursor: 'pointer', padding: '0 0.15rem', lineHeight: 1, display: 'flex', alignItems: 'center', gap: '0.3rem' }}
                            title={mySongsCollapsed ? t('expandFolder') : t('collapseFolder')}
                          ><ChevronIcon collapsed={mySongsCollapsed} color="#ffffff" /></button>
                          <span
                            onClick={() => pickFolder(filtered)}
                            title={t('clickToSelectFolder')}
                            style={{ flex: 1, color: '#ffffff', fontSize: '0.75rem', fontWeight: 400, textTransform: 'uppercase', letterSpacing: '0.08em', cursor: 'pointer' }}
                          >{t('mySongsFolder')} <span style={{ color: '#64748b', fontWeight: 'normal' }}>({filtered.length})</span></span>
                        </div>
                        {!mySongsCollapsed && (savedSongs.length === 0 ? (
                          <div style={{ color: '#64748b', fontSize: '0.75rem', fontStyle: 'italic', padding: '0.4rem 0.5rem' }}>
                            {t('noSongsStored')}
                          </div>
                        ) : folders.length === 0 ? (
                          <div style={{ color: '#64748b', fontSize: '0.75rem', fontStyle: 'italic', padding: '0.4rem 0.5rem' }}>
                            {t('noResults')}
                          </div>
                        ) : (
                          <div style={{ marginLeft: '0.5rem' }}>
                            {folders.map(folder => (
                      <div key={folder}>
                        <div
                          onClick={(e) => e.stopPropagation()}
                          style={{
                            display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.25rem 0',
                            borderBottom: '1px solid #334155', marginBottom: '0.25rem',
                            background: byFolder[folder].every(s => exportSelection.has(s.id))
                              ? 'rgba(251,191,36,0.14)'
                              : (byFolder[folder].some(s => exportSelection.has(s.id)) ? 'rgba(251,191,36,0.06)' : 'transparent'),
                            userSelect: 'none',
                          }}
                        >
                          {renamingFolder === folder ? (
                            <input
                              autoFocus
                              value={renameFolderInput}
                              onChange={e => setRenameFolderInput(e.target.value)}
                              onKeyDown={e => { if (e.key === 'Enter') handleRenameFolder(folder, renameFolderInput); if (e.key === 'Escape') setRenamingFolder(null); }}
                              onBlur={() => handleRenameFolder(folder, renameFolderInput)}
                              style={{ flex: 1, background: '#0f172a', color: '#e2e8f0', border: '1px solid #3b82f6', borderRadius: '4px', padding: '0.1rem 0.4rem', fontSize: '0.75rem', fontWeight: 'bold' }}
                            />
                          ) : (
                            <>
                              <button
                                onClick={() => toggleFolderCollapsed(folder)}
                                style={{ background: 'none', border: 'none', color: '#cbd5e1', cursor: 'pointer', padding: '0 0.15rem', lineHeight: 1, display: 'flex', alignItems: 'center', gap: '0.3rem' }}
                                title={collapsedFolders.has(folder) ? t('expandFolder') : t('collapseFolder')}
                              ><ChevronIcon collapsed={collapsedFolders.has(folder)} color="#ffffff" /></button>
                              <span
                                onClick={() => pickFolder(byFolder[folder])}
                                title={t('clickToSelectFolder')}
                                style={{ flex: 1, color: '#ffffff', fontSize: '0.75rem', fontWeight: 400, textTransform: 'uppercase', letterSpacing: '0.08em', cursor: 'pointer' }}
                              >{folder} <span style={{ color: '#64748b', fontWeight: 'normal' }}>({byFolder[folder].length})</span></span>
                              <button
                                onClick={() => { setRenamingFolder(folder); setRenameFolderInput(folder); }}
                                style={{ background: 'none', border: 'none', color: '#475569', cursor: 'pointer', fontSize: '0.75rem', padding: '0 0.2rem', lineHeight: 1 }}
                                title={t('renameFolderTooltip')}
                              ><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-1px' }}><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>
                            </>
                          )}
                        </div>
                        {!collapsedFolders.has(folder) && byFolder[folder].map((s, ri) => (
                          <div
                            key={s.id}
                            className="lib-row"
                            onClick={(e) => { e.stopPropagation(); pickSong(s.id, e, visibleSongIds); }}
                            style={{
                              display: 'flex', alignItems: 'center', gap: '0.5rem', padding: '0.26rem 0.4rem',
                              background: exportSelection.has(s.id)
                                ? 'rgba(251,191,36,0.18)'
                                : (s.id === currentSongId ? 'rgba(59,130,246,0.15)' : (ri % 2 ? 'rgba(255,255,255,0.035)' : 'transparent')),
                              borderLeft: `3px solid ${exportSelection.has(s.id) ? '#fbbf24' : 'transparent'}`,
                              cursor: 'pointer', userSelect: 'none',
                            }}
                          >
                            {renamingSongId === s.id ? (
                              <input
                                autoFocus
                                value={renameSongInput}
                                onChange={(e) => setRenameSongInput(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') handleRenameSong(s, renameSongInput);
                                  if (e.key === 'Escape') { setRenamingSongId(null); setRenameSongInput(''); }
                                }}
                                onBlur={() => handleRenameSong(s, renameSongInput)}
                                style={{ flex: 1, background: '#0f172a', color: '#e2e8f0', border: '1px solid #3b82f6', borderRadius: '4px', padding: '0.2rem 0.5rem', fontSize: '0.875rem' }}
                              />
                            ) : (
                              <span
                                onDoubleClick={() => handleLoadSong(s.id)}
                                title={t('doubleClickToLoad')}
                                style={{ flex: 1, cursor: 'pointer', color: s.id === currentSongId ? '#bfdbfe' : '#60a5fa', fontSize: '0.85rem', fontWeight: 300, display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                <span>{s.name}</span>
                                <button
                                  onClick={(e) => { e.stopPropagation(); setRenamingSongId(s.id); setRenameSongInput(s.name); }}
                                  onDoubleClick={(e) => e.stopPropagation()}
                                  style={{ background: 'none', border: 'none', color: '#475569', cursor: 'pointer', fontSize: '0.75rem', padding: '0 0.2rem', lineHeight: 1 }}
                                  title={t('renameTooltip')}
                                ><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-1px' }}><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>
                                <span style={{ color: '#64748b', fontSize: '0.75rem' }}>{s.date}</span>
                              </span>
                            )}
                            <button
                              onClick={(e) => { e.stopPropagation(); setMoveSongTarget({ id: s.id, name: s.name, folder: s.folder || 'Algemeen', patterns: s.patterns, bpm: s.bpm }); setMoveSongFolderInput(''); }}
                              style={{ background: 'transparent', color: '#94a3b8', border: '1px solid #475569', borderRadius: '4px', padding: '0.25rem 0.6rem', fontSize: '0.8rem', cursor: 'pointer' }}
                              title={t('moveToOtherFolder')}
                            ><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-2px' }}><path d="M2 4.2h3.4l1.2 1.4H14v6.6a.6.6 0 0 1-.6.6H2.6a.6.6 0 0 1-.6-.6z"/></svg></button>
                            <button
                              onClick={(e) => { e.stopPropagation(); handleExportSong(s); }}
                              style={{ background: 'transparent', color: '#94a3b8', border: '1px solid #475569', borderRadius: '4px', padding: '0.25rem 0.6rem', fontSize: '0.8rem', cursor: 'pointer' }}
                              title={t('exportSongTitle')}
                            ><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ verticalAlign: '-2px' }}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg></button>
                          </div>
                        ))}
                      </div>
                            ))}
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                </div>
              </div>
            </div>
          )}
        </div>
      </header>
      
      <div className="main-layout">

        {/* Floating drum panel */}
        <div
          ref={drumPanelRef}
          className="drum-section-float glass-panel"
          style={{
            position: 'fixed',
            left: drumPos.x,
            top: drumPos.y,
            // Bij collapse: een kwart van de gekozen breedte (met een minimum
            // zodat de header altijd leesbaar blijft).
            width: drumCollapsed ? Math.max(140, Math.round(drumSize.w / 4)) : drumSize.w,
            height: drumCollapsed ? 'auto' : (drumSize.h ?? 'auto'),
            minWidth: drumCollapsed ? '140px' : '180px',
            minHeight: drumCollapsed ? 0 : '160px',
            zIndex: 100,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          }}
        >
          {/* Drag handle / title bar */}
          <div
            onMouseDown={(e) => { e.preventDefault(); startDrumInteract('drag', e.clientX, e.clientY); }}
            onTouchStart={(e) => { e.preventDefault(); startDrumInteract('drag', e.touches[0].clientX, e.touches[0].clientY); }}
            onDoubleClick={(e) => { e.preventDefault(); setDrumCollapsed(c => !c); }}
            style={{
              cursor: 'grab',
              background: drumCollapsed ? 'rgba(34,197,94,0.18)' : 'rgba(34,197,94,0.12)',
              borderBottom: '1px solid rgba(34,197,94,0.3)',
              padding: '4px 8px',
              fontSize: '0.65rem',
              color: '#86efac',
              userSelect: 'none',
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              touchAction: 'none',
            }}
          >
            <span style={{ letterSpacing: '1px' }}>⠿</span>
            <span style={{ color: '#86efac' }}>{t('instrument')}</span>
            {soundsLoading && <span role="status" style={{ color: '#fbbf24' }}>{t('soundsLoading')}</span>}
            <span
              onClick={(e) => { e.stopPropagation(); setDrumCollapsed(c => !c); }}
              onMouseDown={(e) => e.stopPropagation()}
              onTouchStart={(e) => e.stopPropagation()}
              style={{ marginLeft: 'auto', fontSize: '0.7rem', color: '#4ade80', cursor: 'pointer', padding: '0 6px' }}
            >{drumCollapsed ? '▸' : '▾'}</span>
          </div>

          {/* Content — verborgen wanneer ingeklapt */}
          <div style={{ flex: 1, overflow: 'auto', minHeight: 0, display: drumCollapsed ? 'none' : 'block' }}>
            <DrumPad
              notationPack={notationPack}
              instrumentPack={instrumentPack}
              onTrigger={handleDrumTrigger}
              inputMode={inputMode}
              setInputMode={setInputMode}
              onGongTrigger={handleGongFromInstrument}
              gongActive={(() => {
                if (!activeSlot) return false;
                const pat = song.find(p => p.id === activeSlot.patternId);
                if (!pat) return false;
                const beatStart = Math.floor(activeSlot.startIndex / 12) * 12;
                return (pat.gong || []).some(g => g >= beatStart && g < beatStart + 12);
              })()}
              soundSettings={soundSettings}
              onSoundSettingsChange={setSoundSettings}
              onPreviewSound={handlePreviewSound}
              cursorOffsetMs={cursorOffsetMs}
              onCursorOffsetChange={setCursorOffsetMs}
              availablePacks={availablePacks}
              notationPackId={notationPackId}
              onNotationPackChange={setNotationPackId}
              voicePackId={voicePackId}
              onVoicePackChange={setVoicePackId}
            />
          </div>

          {/* Resize handle — bottom-right corner, verborgen wanneer ingeklapt */}
          {!drumCollapsed && <div
            onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); startDrumInteract('resize', e.clientX, e.clientY); }}
            onTouchStart={(e) => { e.preventDefault(); e.stopPropagation(); startDrumInteract('resize', e.touches[0].clientX, e.touches[0].clientY); }}
            style={{
              position: 'absolute', bottom: 0, right: 0,
              width: '18px', height: '18px',
              cursor: 'nwse-resize',
              touchAction: 'none',
              display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end',
              padding: '2px',
            }}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
              <line x1="9" y1="1" x2="1" y2="9" stroke="#475569" strokeWidth="1.5" strokeLinecap="round"/>
              <line x1="9" y1="5" x2="5" y2="9" stroke="#475569" strokeWidth="1.5" strokeLinecap="round"/>
            </svg>
          </div>}
        </div>

        <main className="sequencer-section">
        <div className="song-timeline">
          <div style={{ padding: '0.4rem 1rem 0.2rem', fontSize: '1.1rem', fontWeight: 'bold', color: '#e2e8f0', letterSpacing: '0.02em', textAlign: 'center' }}>
            {songName}{isModifiedSinceSave && <span style={{ color: '#fbbf24', marginLeft: 6 }} title={t('unsavedChangesSuffix')}>•</span>}
          </div>
          <SongMap
            song={song}
            activePatternId={activePatternId}
            open={showSongMap}
            onClose={() => setShowSongMap(false)}
            onActivate={(id) => {
              setActivePatternId(id);
              setActiveSlot(prev => prev ? { ...prev, patternId: id, startIndex: 0, endIndex: 0 } : { patternId: id, trackId: 'anak', startIndex: 0, endIndex: 0 });
              setTimeout(() => document.getElementById(`block-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 250);
            }}
            onMoveUp={movePatternUp}
            onMoveDown={movePatternDown}
            isLocked={isLocked}
          />
          {(() => {
            let offset = 0;
            let inheritedBpm = bpm;
            return song.map((pattern, idx) => {
              const patternInheritedBpm = inheritedBpm;
              // Update inheritedBpm for the next pattern: if this pattern has
              // an active tempoTrack, use its last point; otherwise carry over.
              const tt = pattern.tempoTrack;
              if (tt && tt.length > 0 && pattern.tempoTrackEnabled !== false) {
                const sorted = [...tt].sort((a, b) => a.slot - b.slot);
                inheritedBpm = sorted[sorted.length - 1].bpm;
              }
              const measureOffset = offset;
              offset += Math.ceil(pattern.anak.length / 48);
              return (
                <Fragment key={pattern.id}>
                  {idx > 0 && !isLocked && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', margin: '0', padding: '0 1rem' }}>
                      <div style={{ flex: 1, height: '1px', background: 'rgba(255,255,255,0.04)' }} />
                      <button
                        onClick={() => insertSongBlockAfter(song[idx - 1].id)}
                        style={{ background: 'transparent', color: '#334155', border: '1px solid #1e293b', borderRadius: '4px', padding: '0.05rem 0.5rem', fontSize: '0.7rem', cursor: 'pointer', lineHeight: 1.4 }}
                        title={t('insertSection')}
                      >{t('insertSectionBtn')}</button>
                      <div style={{ flex: 1, height: '1px', background: 'rgba(255,255,255,0.04)' }} />
                    </div>
                  )}
                  <div
                    id={`block-${pattern.id}`}
                    draggable
                    onDragStart={() => setDragPatId(pattern.id)}
                    onDragOver={(e) => { e.preventDefault(); setDragOverPatId(pattern.id); }}
                    onDragLeave={() => setDragOverPatId(null)}
                    onDrop={() => handlePatternDrop(pattern.id)}
                    style={{ outline: dragOverPatId === pattern.id && dragPatId !== pattern.id ? '2px dashed #3b82f6' : 'none', borderRadius: '8px' }}
                  >
                    <PatternEditor
                      pattern={pattern}
                      notationPack={notationPack}
                      instrumentPack={instrumentPack}
                      isActive={pattern.id === activePatternId}
                      onFocus={() => setActivePatternId(pattern.id)}
                      updatePattern={(newPat) => updatePattern(pattern.id, newPat)}
                      activeSlot={activeSlot}
                      setActiveSlot={setActiveSlot}
                      setInputMode={setInputMode}
                      clipboard={clipboard}
                      setClipboard={setClipboard}
                      handleUndo={handleUndo}
                      handleRedo={handleRedo}
                      undoStack={undoStack}
                      redoStack={redoStack}
                      bpm={bpm}
                      inheritedBpm={patternInheritedBpm}
                      realtimeBpm={realtimeBpm}
                      handleBpmChange={handleBpmChange}
                      onDrumTrigger={handleDrumTrigger}
                      isRecording={isRecording}
                      isPlaying={isPlaying}
                      togglePlay={togglePlay}
                      cursorNudge={cursorNudge}
                      moveCursor={moveCursor}
                      setCursorTrack={setCursorTrack}
                      gridResolution={gridResolution}
                      magneticInput={magneticInput}
                      setGridResolution={setGridResolution}
                      setMagneticInput={setMagneticInput}
                      autoQuantize={autoQuantize}
                      setAutoQuantize={setAutoQuantize}
                      onSnapToGrid={snapSelectionToGrid}
                      inputEnabled={inputEnabled}
                      setInputEnabled={setInputEnabled}
                      savedSnippets={savedSnippets}
                      handleSaveSnippet={handleSaveSnippet}
                      handleInsertSnippet={handleInsertSnippet}
                      handleDeleteSnippet={handleDeleteSnippet}
                      handleRenameSnippet={handleRenameSnippet}
                      handleMoveSnippetToFolder={handleMoveSnippetToFolder}
                      handleRenameSnippetFolder={handleRenameSnippetFolder}
                      handleDeleteSnippetSilently={handleDeleteSnippetSilently}
                      factorySnippets={dbSnippetTemplates}
                      isAdmin={isAdmin}
                      onPublishSnippetTemplate={publishSnippetTemplate}
                      onRemoveSnippetTemplate={removeSnippetTemplate}
                      handleExportSnippets={handleExportSnippets}
                      handleImportSnippets={handleImportSnippets}
                      insertMeasure={() => insertMeasure(pattern.id, activeSlot ? activeSlot.startIndex : 0)}
                      deleteMeasure={() => deleteMeasure(pattern.id, activeSlot ? activeSlot.startIndex : 0)}
                      deleteMeasuresFromEnd={(count) => deleteMeasuresFromEnd(pattern.id, count)}
                      measureOffset={measureOffset}
                      loopRange={loopRange}
                      soloTrack={mutedTrack}
                      onToggleSolo={toggleSolo}
                      metronomeMode={metronomeMode}
                      setMetronomeMode={setMetronomeMode}
                      metronomeVolume={metronomeVolume}
                      setMetronomeVolume={setMetronomeVolume}
                      onUpdateTempoTrack={handleUpdateTempoTrack}
                      onToggleAllTempoOpen={handleToggleAllTempoOpen}
                      globalTempoOpenSignal={globalTempoOpenSignal}
                      onSeek={handleSeek}
                      trackVolumes={trackVolumes}
                      onTrackVolumeChange={(track, val) => setTrackVolumes(v => ({ ...v, [track]: val }))}
                      onDuplicate={() => duplicateSongBlock(pattern.id)}
                      onDelete={() => handleDeleteSongBlock(pattern.id)}
                      canDelete={song.length > 1}
                      isLocked={isLocked}
                      isLooped={loopedSections.includes(pattern.id)}
                      onToggleSectionLoop={() => handleToggleSectionLoop(pattern.id)}
                      onRulerLoop={(startSlot, endSlot) => handleRulerLoop(pattern.id, startSlot, endSlot)}
                      onClearRulerLoop={handleClearRulerLoop}
                    />
                  </div>
                </Fragment>
              );
            });
          })()}

          {/* Append new block at the bottom — sticky zodat altijd bereikbaar.
              Niet in performance (locked) modus: daar kun je niet bewerken. */}
          {!isLocked && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', margin: '0.5rem 0 0', padding: '0.4rem 1rem', position: 'sticky', bottom: 0, background: 'var(--bg-primary, #0f172a)', borderTop: '1px solid var(--border-subtle)', zIndex: 10 }}>
            <div style={{ flex: 1, height: '1px', background: 'var(--border-subtle)' }} />
            <button
              onClick={addSongBlock}
              style={{ background: 'transparent', color: '#10b981', border: '1px solid #10b981', borderRadius: '4px', padding: '0.25rem 0.8rem', fontSize: '0.8rem', cursor: 'pointer', fontWeight: 'bold' }}
              title={t('addBlockTooltip')}
            >{t('addBlock')}</button>
            <div style={{ flex: 1, height: '1px', background: 'var(--border-subtle)' }} />
          </div>
          )}
        </div>
        </main>
      </div>

      {/* ── Toast (auto-dismiss feedback) ─────────────────────────────── */}
      {toast && (
        <div
          role="status"
          style={{
            position: 'fixed', bottom: '4.5rem', left: '50%', transform: 'translateX(-50%)',
            background: toast.kind === 'error' ? '#7f1d1d' : '#1d4ed8',
            color: '#fff', padding: '0.55rem 1.1rem', borderRadius: '8px',
            width: 'max-content', maxWidth: 'min(90vw, 480px)', textAlign: 'center',
            fontSize: '0.85rem', fontWeight: 'bold',
            boxShadow: '0 6px 24px rgba(0,0,0,0.45)',
            zIndex: 9500, pointerEvents: 'none',
            animation: 'fadein 0.18s ease-out',
          }}
        >{toast.message}</div>
      )}

      {/* ── Dubbele-songnaam dialoog: overschrijven / nummeren / annuleren ───── */}
      {overwritePrompt && (
        <div
          onClick={() => setOverwritePrompt(null)}
          style={{ position: 'fixed', inset: 0, zIndex: 10000, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ background: 'var(--panel-bg)', border: '1px solid #2b3650', borderRadius: '12px', padding: '1.5rem', width: 'min(92vw, 380px)', boxShadow: '0 18px 44px rgba(0,0,0,0.55)', color: '#e2e8f0' }}
          >
            <div style={{ margin: '-1.5rem -1.5rem 1rem', padding: '0.7rem 1.1rem', background: 'var(--header-bg)', borderBottom: '1px solid #2b3650', borderRadius: '11px 11px 0 0', boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.07)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.9, color: '#f1f5f9' }}><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
              <span style={{ fontSize: '0.95rem', color: '#f1f5f9', fontWeight: 400, letterSpacing: '0.01em' }}>{t('songExistsTitle')}</span>
            </div>
            <div style={{ fontSize: '0.875rem', color: '#cbd5e1', marginBottom: '1.2rem', lineHeight: 1.4 }}>
              {t('songExistsBody')(overwritePrompt.name, overwritePrompt.folder)}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              <button onClick={confirmOverwriteSave} style={{ background: '#ef4444', color: '#fff', border: 'none', borderRadius: '6px', padding: '0.6rem', cursor: 'pointer', fontWeight: 'bold', fontSize: '0.875rem' }}>{t('overwriteBtn')}</button>
              <button onClick={confirmNumberedSave} style={{ background: '#334155', color: '#e2e8f0', border: '1px solid #475569', borderRadius: '6px', padding: '0.6rem', cursor: 'pointer', fontSize: '0.875rem' }}>{t('saveAsLabel')(makeUniqueSongName(overwritePrompt.name, overwritePrompt.folder))}</button>
              <button onClick={() => setOverwritePrompt(null)} style={{ background: 'transparent', color: '#94a3b8', border: 'none', padding: '0.4rem', cursor: 'pointer', fontSize: '0.85rem' }}>{t('cancelLabel')}</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Dubbele-snippetnaam dialoog: overschrijven / nummeren / annuleren ──── */}
      {snippetOverwritePrompt && (
        <div
          onClick={() => setSnippetOverwritePrompt(null)}
          style={{ position: 'fixed', inset: 0, zIndex: 10000, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ background: 'var(--panel-bg)', border: '1px solid #2b3650', borderRadius: '12px', padding: '1.5rem', width: 'min(92vw, 380px)', boxShadow: '0 18px 44px rgba(0,0,0,0.55)', color: '#e2e8f0' }}
          >
            <div style={{ margin: '-1.5rem -1.5rem 1rem', padding: '0.7rem 1.1rem', background: 'var(--header-bg)', borderBottom: '1px solid #2b3650', borderRadius: '11px 11px 0 0', boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.07)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.9, color: '#f1f5f9' }}><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
              <span style={{ fontSize: '0.95rem', color: '#f1f5f9', fontWeight: 400, letterSpacing: '0.01em' }}>{t('snippetExistsTitle')}</span>
            </div>
            <div style={{ fontSize: '0.875rem', color: '#cbd5e1', marginBottom: '1.2rem', lineHeight: 1.4 }}>
              {t('snippetExistsBody')(snippetOverwritePrompt.name, snippetOverwritePrompt.folder)}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
              <button onClick={confirmSnippetOverwrite} style={{ background: '#ef4444', color: '#fff', border: 'none', borderRadius: '6px', padding: '0.6rem', cursor: 'pointer', fontWeight: 'bold', fontSize: '0.875rem' }}>{t('overwriteBtn')}</button>
              <button onClick={confirmSnippetNumbered} style={{ background: '#334155', color: '#e2e8f0', border: '1px solid #475569', borderRadius: '6px', padding: '0.6rem', cursor: 'pointer', fontSize: '0.875rem' }}>{t('saveAsLabel')(makeUniqueSnippetName(snippetOverwritePrompt.name, snippetOverwritePrompt.folder))}</button>
              <button onClick={() => setSnippetOverwritePrompt(null)} style={{ background: 'transparent', color: '#94a3b8', border: 'none', padding: '0.4rem', cursor: 'pointer', fontSize: '0.85rem' }}>{t('cancelLabel')}</button>
            </div>
          </div>
        </div>
      )}

      {/* ── Migration dialog (one-time, when legacy localStorage songs exist) ── */}
      <MigrationDialog />

      {/* ── Handleiding Modal ──────────────────────────────────────────── */}
      {showManual && (
        <div
          onClick={() => setShowManual(false)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 2000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{ background: 'var(--panel-bg)', border: '1px solid #2b3650', borderRadius: '12px', width: '100%', maxWidth: '680px', maxHeight: '85vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.7rem 1.1rem', background: 'var(--header-bg)', borderBottom: '1px solid #2b3650', boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.07)' }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.95rem', color: '#f1f5f9', fontWeight: 400, letterSpacing: '0.01em' }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.9 }}><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
                {t('manualTitle')}
              </span>
              <button onClick={() => setShowManual(false)} style={{ background: 'transparent', border: 'none', color: '#94a3b8', fontSize: '1.3rem', cursor: 'pointer', lineHeight: 1 }}>✕</button>
            </div>
            <div style={{ overflowY: 'auto', padding: '1.2rem', color: '#cbd5e1', fontSize: '0.85rem', lineHeight: 1.7 }}>
              {t('manualSections').map(({ title, body }) => (
                <div key={title} style={{ marginBottom: '1rem' }}>
                  <div style={{ fontWeight: 'bold', color: '#f1f5f9', marginBottom: '0.3rem' }}>{title}</div>
                  <div style={{ color: '#94a3b8', whiteSpace: 'pre-line' }}>{body}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ── Welkomstmodal — credits bij eerste opening ─────────────────── */}
      {showWelcome && (() => {
        const credits = (t('manualSections') || []).find(s => /credits|penghargaan/i.test(s.title));
        if (!credits) return null;
        return (
          <div
            onClick={dismissWelcome}
            style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.78)', zIndex: 2100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem' }}
          >
            <div
              onClick={e => e.stopPropagation()}
              style={{ background: '#1e293b', border: '1px solid #d4af37', borderRadius: '12px', width: '100%', maxWidth: '560px', maxHeight: '85vh', display: 'flex', flexDirection: 'column', overflow: 'hidden', boxShadow: '0 20px 60px rgba(0,0,0,0.6)' }}
            >
              <div style={{ padding: '1.3rem 1.4rem 0.8rem', borderBottom: '1px solid #334155', textAlign: 'center' }}>
                <div style={{ fontSize: '0.7rem', color: '#d4af37', letterSpacing: '0.18em', textTransform: 'uppercase', marginBottom: '0.3rem' }}>{t('welcomeTitle')}</div>
                <div style={{ fontWeight: 'bold', fontSize: '1.4rem', color: '#f1f5f9' }}>Kendang Pasunanda</div>
              </div>
              <div style={{ overflowY: 'auto', padding: '1.2rem 1.4rem', color: '#cbd5e1', fontSize: '0.85rem', lineHeight: 1.7, whiteSpace: 'pre-line' }}>
                <div style={{ fontWeight: 'bold', color: '#f1f5f9' }}>{t('introTitle')}</div>
                <div style={{ marginBottom: '1.2rem' }}>{t('introBody')}</div>
                {credits.body}
              </div>
              <div style={{ padding: '0.8rem 1.4rem 1.1rem', borderTop: '1px solid #334155', display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  onClick={dismissWelcome}
                  style={{ background: '#d4af37', color: '#1e293b', border: 'none', borderRadius: '6px', padding: '0.5rem 1.2rem', fontSize: '0.85rem', cursor: 'pointer', fontWeight: 'bold' }}
                >{t('welcomeClose')}</button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

export default App;
