import type { Book } from './book';

export type GlossaryStatus = 'with' | 'without' | 'unknown';

export const GLOSSARY_URL = 'https://github.com/yuukoamamiya/pdf2epub-for-antigravity/tree/main/glossaries';

const MODELS_WITH_GLOSSARY = new Set(['gemini 3.8 flash']);
const MODELS_WITHOUT_GLOSSARY = new Set(['gemini 3.1 pro preview', 'gemini 2.5 pro']);

/** Which glossary workflow the source model was translated with; unknown models stay unlabelled. */
export function glossaryStatus(model: string): GlossaryStatus {
  const normalized = model.trim().toLocaleLowerCase('en');
  if (MODELS_WITH_GLOSSARY.has(normalized)) return 'with';
  if (MODELS_WITHOUT_GLOSSARY.has(normalized)) return 'without';
  return 'unknown';
}

export const editionLabel = (book: Book) =>
  book.edition.kind === 'transcription' ? '中文出版物转录' : book.edition.model;
