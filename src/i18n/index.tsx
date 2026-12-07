import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { translate, type AppLanguage, type Translator } from "./translate.ts";

export { translate, type AppLanguage, type Translator } from "./translate.ts";
export type { TranslationKey } from "./en.ts";

const LanguageContext = createContext<AppLanguage>("en");

export function I18nProvider({ language, children }: { language: AppLanguage; children: ReactNode }) {
  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);
  return <LanguageContext.Provider value={language}>{children}</LanguageContext.Provider>;
}

export function useI18n(selected?: AppLanguage) {
  const inherited = useContext(LanguageContext);
  const language = selected ?? inherited;
  const t: Translator = useMemo(() => (key, params) => translate(language, key, params), [language]);
  return { language, t };
}
