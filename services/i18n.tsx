/**
 * Internationalisation core.
 *
 * Two locales for now: `zh-CN` and `en`. The locale decides the wording, and
 * nothing else: which map engine renders is a question of where the viewer is,
 * and lives in `services/mapProvider.ts`.
 *
 * No i18n library on purpose: the app needs key lookup with interpolation, a
 * persisted choice and locale-aware Intl formatting, and nothing else. The
 * dictionaries cannot drift apart, because `en` is typed as
 * `Record<MessageKey, string>` -- a missing or misspelled key is a compile
 * error, not a runtime fallback.
 *
 * Locale resolution, first match wins:
 *   1. `?lang=` in the URL (shareable, and what a screenshot link carries)
 *   2. `localStorage` (the user's explicit choice)
 *   3. `navigator.languages` (first run on a device)
 *   4. `en` -- an unknown language must not fall back to Chinese
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { zhCN } from '../i18n/zh-CN';
import { en } from '../i18n/en';

export type Locale = 'zh-CN' | 'en';

/** Every message key, derived from the zh-CN dictionary. */
export type MessageKey = keyof typeof zhCN;

export const LOCALES: Array<{ id: Locale; label: string; htmlLang: string }> = [
  { id: 'zh-CN', label: '简体中文', htmlLang: 'zh-CN' },
  { id: 'en', label: 'English', htmlLang: 'en' },
];

const STORAGE_KEY = 'ovmsmate:locale';
const DEFAULT_LOCALE: Locale = 'en';

const DICTS: Record<Locale, Record<MessageKey, string>> = {
  'zh-CN': zhCN,
  en,
};

/**
 * `zh-Hans`, `zh-CN` and plain `zh` all mean "Simplified Chinese" here.
 *
 * Traditional Chinese is deliberately folded in for now: it is still a Chinese
 * user reading a Chinese UI, and the map provider rule is about the language,
 * not the script. When `zh-TW` becomes its own locale, that decision has to be
 * revisited here -- it would otherwise silently switch those users to a map
 * with a different coordinate system.
 */
function normalise(raw: string | null | undefined): Locale | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (value.startsWith('zh')) return 'zh-CN';
  if (value.startsWith('en')) return 'en';
  return null;
}

function readStored(): Locale | null {
  try {
    return normalise(localStorage.getItem(STORAGE_KEY));
  } catch {
    // Private mode and some WebViews throw on storage access.
    return null;
  }
}

function readQuery(): Locale | null {
  try {
    return normalise(new URLSearchParams(window.location.search).get('lang'));
  } catch {
    return null;
  }
}

function readNavigator(): Locale | null {
  const candidates =
    typeof navigator !== 'undefined'
      ? [...(navigator.languages ?? []), navigator.language]
      : [];
  for (const candidate of candidates) {
    const locale = normalise(candidate);
    if (locale) return locale;
  }
  return null;
}

export function detectLocale(): Locale {
  return readQuery() ?? readStored() ?? readNavigator() ?? DEFAULT_LOCALE;
}

/** Values interpolated into a message as `{name}`. */
export type TranslateParams = Record<string, string | number>;

/** Lookup without React, for helpers that only receive a locale. */
export function translate(locale: Locale, key: MessageKey, params?: TranslateParams): string {
  const dict = DICTS[locale] ?? DICTS[DEFAULT_LOCALE];
  let message = dict[key] ?? DICTS[DEFAULT_LOCALE][key] ?? key;
  if (params) {
    for (const [name, value] of Object.entries(params)) {
      message = message.split(`{${name}}`).join(String(value));
    }
  }
  return message;
}

// --- Intl helpers ----------------------------------------------------------
// Formatters are memoised per locale: constructing one per render is the usual
// way an Intl-heavy list ends up janky.

const dateTimeCache = new Map<string, Intl.DateTimeFormat>();

function formatter(
  cache: Map<string, Intl.DateTimeFormat>,
  locale: Locale,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${locale}:${JSON.stringify(options)}`;
  let fmt = cache.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, options);
    cache.set(key, fmt);
  }
  return fmt;
}

function toDate(value: string | number | Date): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatDateTime(value: string | number | Date, locale: Locale): string {
  const date = toDate(value);
  if (!date) return '—';
  return formatter(dateTimeCache, locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function formatDate(value: string | number | Date, locale: Locale): string {
  const date = toDate(value);
  if (!date) return '—';
  return formatter(dateTimeCache, locale, { dateStyle: 'medium' }).format(date);
}

export function formatTime(value: string | number | Date, locale: Locale): string {
  const date = toDate(value);
  if (!date) return '—';
  return formatter(dateTimeCache, locale, { hour: '2-digit', minute: '2-digit' }).format(date);
}

const numberCache = new Map<string, Intl.NumberFormat>();

export function formatNumber(value: number, locale: Locale, maximumFractionDigits = 0): string {
  const key = `${locale}:${maximumFractionDigits}`;
  let fmt = numberCache.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, { maximumFractionDigits });
    numberCache.set(key, fmt);
  }
  return fmt.format(value);
}

// --- React wiring ----------------------------------------------------------

interface I18nState {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: (key: MessageKey, params?: TranslateParams) => string;
}

const I18nContext = createContext<I18nState | null>(null);

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [locale, setLocaleState] = useState<Locale>(() => detectLocale());

  useEffect(() => {
    const entry = LOCALES.find((l) => l.id === locale);
    if (entry) document.documentElement.lang = entry.htmlLang;
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // An unpersistable choice still applies to this session.
    }
  }, []);

  const t = useCallback(
    (key: MessageKey, params?: TranslateParams) => translate(locale, key, params),
    [locale],
  );

  const value = useMemo<I18nState>(
    () => ({ locale, setLocale, t }),
    [locale, setLocale, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export function useI18n(): I18nState {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useI18n must be used inside I18nProvider');
  return ctx;
}
