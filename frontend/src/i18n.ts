import { NoticeIndex, type Params } from './notice-index';
import dictionary from '../../shared/messages.json';
import languages from '../../shared/languages.json';

async function fetchDictionary(url: URL): Promise<Messages> {
  const response = await fetch(url, { credentials: 'same-origin', cache: 'no-cache', signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error('language.download_failed');
  return response.json() as Promise<Messages>;
}
const loaders = {
  'zh-Hans': () => fetchDictionary(new URL('../../shared/locales/zh-Hans.json', import.meta.url)),
  hi: () => fetchDictionary(new URL('../../shared/locales/hi.json', import.meta.url)),
  es: () => fetchDictionary(new URL('../../shared/locales/es.json', import.meta.url)),
  ar: () => fetchDictionary(new URL('../../shared/locales/ar.json', import.meta.url)),
  fr: () => fetchDictionary(new URL('../../shared/locales/fr.json', import.meta.url)),
  bn: () => fetchDictionary(new URL('../../shared/locales/bn.json', import.meta.url)),
  'pt-BR': () => fetchDictionary(new URL('../../shared/locales/pt-BR.json', import.meta.url)),
  ur: () => fetchDictionary(new URL('../../shared/locales/ur.json', import.meta.url)),
  id: () => fetchDictionary(new URL('../../shared/locales/id.json', import.meta.url)),
  de: () => fetchDictionary(new URL('../../shared/locales/de.json', import.meta.url)),
};
export type Language = 'ru' | 'en' | keyof typeof loaders;
export type MessageKey = keyof typeof dictionary;
export const supportedLanguages = languages as ReadonlyArray<{ id: Language; locale: string; name: string; search: string; direction: 'ltr' | 'rtl' }>;
const languageById = new Map(supportedLanguages.map(item => [item.id, item]));
const messageKeys = Object.keys(dictionary) as MessageKey[];
const notices = new NoticeIndex<MessageKey>();
type Messages = Record<MessageKey, string>;
const messages = new Map<Language, Messages>();
for (const language of ['ru', 'en'] as const) {
  const copy = Object.fromEntries(messageKeys.map(key => [key, dictionary[key][language]])) as Messages;
  notices.add(copy);
  messages.set(language, copy);
}
const pendingLoads = new Map<Language, Promise<Messages>>();
const storageKey = 'rdf.language';
const listeners = new Set<() => void>();
export const isLanguage = (value: unknown): value is Language => languageById.has(value as Language);
function storedLanguage(): Language {
  try { const saved = localStorage.getItem(storageKey); if (isLanguage(saved)) return saved; } catch { /* Optional storage. */ }
  return 'ru';
}
let language: Language = storedLanguage() === 'en' ? 'en' : 'ru';
let languageRequest = 0;
let initialLoadFailed = false;
export const getLanguage = () => language;
export const getLocale = () => languageById.get(language)!.locale;
export const getDirection = () => languageById.get(language)!.direction;
export const languageInitializationFailed = () => initialLoadFailed;
export const subscribeLanguage = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function applyDocumentLanguage() {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = language;
  document.documentElement.dir = getDirection();
}
async function loadLanguage(value: Language): Promise<Messages> {
  const cached = messages.get(value);
  if (cached) return cached;
  let pending = pendingLoads.get(value);
  if (!pending) {
    pending = loaders[value as keyof typeof loaders]().then(download => {
      // Ignore extra keys from a newer deployment, which the current UI cannot render.
      const copy = {} as Messages;
      for (const key of messageKeys) {
        copy[key] = download[key];
        if (typeof copy[key] !== 'string' || !copy[key].trim()) throw new Error('Incomplete locale: ' + value + ':' + key);
      }
      notices.add(copy);
      messages.set(value, copy);
      return copy;
    }).finally(() => pendingLoads.delete(value));
    pendingLoads.set(value, pending);
  }
  return pending;
}
function publishLanguageChange() { for (const listener of listeners) listener(); }
function commitLanguage(value: Language, persist: boolean) {
  const changed = language !== value || initialLoadFailed;
  language = value;
  initialLoadFailed = false;
  if (persist) try { localStorage.setItem(storageKey, value); } catch { /* Optional storage. */ }
  applyDocumentLanguage();
  if (changed) publishLanguageChange();
}
/** Only the newest request can commit a language or report a loading failure. */
export async function setLanguage(value: Language, persist = true): Promise<void> {
  if (!isLanguage(value)) return;
  const request = ++languageRequest;
  try {
    if (!messages.has(value)) await loadLanguage(value);
  } catch (error) {
    if (request !== languageRequest) return;
    initialLoadFailed = true;
    publishLanguageChange();
    throw error;
  }
  if (request === languageRequest) commitLanguage(value, persist);
}
export async function initializeLanguage(): Promise<void> {
  try { await setLanguage(storedLanguage(), false); }
  catch { /* The rendered language control exposes the failure and retry. */ }
  applyDocumentLanguage();
}
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key === storageKey || event.key === null) {
    void setLanguage(isLanguage(event.newValue) ? event.newValue : 'ru', false).catch(() => {
      // setLanguage publishes failures for the current request only.
    });
  }
});
applyDocumentLanguage();

export function t(key: MessageKey, params?: Params): string {
  const entry = messages.get(language)![key];
  if (typeof entry !== 'string') throw new Error('Missing translation key: ' + key);
  if (!params || !Object.keys(params).length) return entry;
  const value = entry.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(params, name) ? String(params[name] ?? '') : placeholder);
  notices.remember(value, key, params);
  return value;
}

export const isInterfaceMessage = (value: string): boolean => Boolean(notices.resolve(value));

/** Resolve stored server notices as well as current UI copy; raw device output stays untouched. */
export function localizeText(value: string): string {
  const message = notices.resolve(value);
  return message ? t(message.key, message.params) : value;
}

const statusMessages: Partial<Record<number, MessageKey>> = {
  400: 'error.invalid', 422: 'error.invalid', 401: 'error.unauthorized',
  403: 'error.forbidden', 404: 'error.notFound', 409: 'error.conflict',
  413: 'error.tooLarge', 429: 'error.rateLimit',
};
export function errorMessage(status: number, message?: string): string {
  const notice = message && notices.resolve(message);
  if (notice) return t(notice.key, notice.params);
  return t(statusMessages[status] ?? 'error.server');
}

/** API codes resolve through the same dictionary; no feature module mutates global messages. */
export function knownErrorMessages(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of messageKeys.filter(key => key.startsWith('api.'))) {
    Object.defineProperty(result, key.slice(4), { enumerable: true, get: () => t(key) });
  }
  return result;
}
