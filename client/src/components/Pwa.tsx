/// <reference types="vite-plugin-pwa/react" />
import { useEffect, useState } from 'react';
import { Download, RefreshCw, WifiOff } from 'lucide-react';
import { useRegisterSW } from 'virtual:pwa-register/react';

/** Événement non standard exposé par Chrome/Edge pour proposer l'installation. */
type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

const UPDATE_CHECK_INTERVAL = 60 * 60 * 1000;

export function useOnline() {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
}

/** Bandeaux « hors connexion » et « nouvelle version disponible ». */
export function PwaBanners() {
  const online = useOnline();
  const {
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisteredSW(_url, registration) {
      // Les postes de la station restent ouverts longtemps : on vérifie les mises à jour chaque heure.
      if (registration) setInterval(() => void registration.update(), UPDATE_CHECK_INTERVAL);
    },
  });

  if (online && !needRefresh) return null;
  return (
    <div className="fixed inset-x-3 bottom-3 z-[70] flex flex-col items-center gap-2 sm:inset-x-auto sm:right-5 sm:bottom-5 sm:items-end">
      {!online && (
        <div
          role="status"
          aria-live="polite"
          className="flex max-w-md items-start gap-3 rounded-xl bg-amber-500 px-4 py-3 text-xs font-medium text-white shadow-xl"
        >
          <WifiOff size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            Hors connexion. Les opérations ne peuvent pas être enregistrées tant que la connexion
            n’est pas rétablie.
          </span>
        </div>
      )}
      {needRefresh && (
        <div
          role="status"
          aria-live="polite"
          className="flex max-w-md flex-wrap items-center gap-3 rounded-xl bg-ink px-4 py-3 text-xs text-white shadow-xl"
        >
          <RefreshCw size={16} className="shrink-0 text-blue-300" aria-hidden="true" />
          <span className="flex-1">Une nouvelle version de l’application est disponible.</span>
          <button
            type="button"
            onClick={() => setNeedRefresh(false)}
            className="rounded-lg px-2 py-1.5 font-semibold text-slate-300 hover:text-white"
          >
            Plus tard
          </button>
          <button
            type="button"
            onClick={() => void updateServiceWorker(true)}
            className="rounded-lg bg-blue-500 px-3 py-1.5 font-semibold text-white hover:bg-blue-600"
          >
            Recharger
          </button>
        </div>
      )}
    </div>
  );
}

/** Bouton « Installer l'application », affiché seulement quand le navigateur le propose. */
export function InstallAppButton({ className = '' }: { className?: string }) {
  const [installPrompt, setInstallPrompt] = useState<InstallPromptEvent | null>(null);
  useEffect(() => {
    const capture = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as InstallPromptEvent);
    };
    const installed = () => setInstallPrompt(null);
    window.addEventListener('beforeinstallprompt', capture);
    window.addEventListener('appinstalled', installed);
    return () => {
      window.removeEventListener('beforeinstallprompt', capture);
      window.removeEventListener('appinstalled', installed);
    };
  }, []);

  if (!installPrompt) return null;
  return (
    <button
      type="button"
      onClick={async () => {
        await installPrompt.prompt();
        await installPrompt.userChoice;
        setInstallPrompt(null);
      }}
      className={className}
    >
      <Download size={16} /> Installer l’application
    </button>
  );
}
