/**
 * Language switch.
 *
 * Deliberately a plain pair of buttons rather than a `<select>`: it appears on
 * the sign-in screen and in Settings, and a two-locale toggle should be one tap
 * in both places. The choice is persisted by `I18nProvider`.
 *
 * Note what this does *not* change: the map engine follows the viewer's
 * location (see `services/mapProvider.ts`), not the interface language.
 */

import React from 'react';
import { LOCALES, useI18n } from '../services/i18n';

const LanguageSwitch: React.FC<{ className?: string }> = ({ className }) => {
  const { locale, setLocale, t } = useI18n();

  return (
    <div
      className={`inline-flex items-center gap-1 ${className ?? ''}`}
      role="group"
      aria-label={t('language.label')}
    >
      {LOCALES.map((entry) => (
        <button
          key={entry.id}
          type="button"
          onClick={() => setLocale(entry.id)}
          aria-pressed={locale === entry.id}
          className={`px-2 py-1 rounded text-xs font-bold transition-colors ${
            locale === entry.id
              ? 'bg-blue-600 text-white'
              : 'bg-slate-800 text-slate-400 hover:text-slate-200'
          }`}
        >
          {entry.label}
        </button>
      ))}
    </div>
  );
};

export default LanguageSwitch;
