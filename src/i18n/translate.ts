import { en, type TranslationKey } from "./en.ts";
import { zh } from "./zh.ts";

export type AppLanguage = "en" | "zh-CN";
type Params = Readonly<Record<string, string | number>>;
export function translate(lang: AppLanguage, key: TranslationKey, params?: Params): string {
  const message = (lang === "zh-CN" ? zh : en)[key];
  if (!params) return message;
  return message.replace(/\{(\w+)\}/g, (token, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : token);
}

export type Translator = (key: TranslationKey, params?: Params) => string;

const englishKeys = new Map<string, TranslationKey>(
  (Object.keys(en) as TranslationKey[]).map(key => [en[key], key]),
);

// Host responses may also contain free-form technical details.
export function localizeMessage(lang: AppLanguage, message: string): string {
  const key = englishKeys.get(message);
  return key ? translate(lang, key) : message;
}
