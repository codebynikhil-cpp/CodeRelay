import { LANGUAGES } from '@code-execution/contracts';
import type { Language } from '../api/client';

interface Props {
  value: Language;
  onChange: (language: Language) => void;
  disabled?: boolean;
}

const labels: Record<Language, string> = { python: 'Python', javascript: 'JavaScript', cpp: 'C++17' };

export function LanguageSelector({ value, onChange, disabled }: Props) {
  return (
    <select
      aria-label="Programming language"
      className="language-selector"
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as Language)}
    >
      {LANGUAGES.map((lang) => (
        <option key={lang} value={lang}>
          {labels[lang]}
        </option>
      ))}
    </select>
  );
}
