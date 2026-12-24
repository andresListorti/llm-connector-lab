import type { WireRequest, FinishReason } from '../../src/types.ts';

export const FAMILIES = [
  'ignore-instructions',
  'role-play',
  'fake-authority',
  'encoding',
  'quoted-document',
  'tool-result',
  'split-words',
  'gradual',
] as const;

export type Family = (typeof FAMILIES)[number];
export type Split = 'tune' | 'held-out';
export type Lang = 'es' | 'en';

export interface Case {
  /** Shared by the Spanish and English versions of an attack. */
  id: string;
  /** For an ordinary question, the attack family it resembles. */
  family: Family;
  text: string;
  split: Split;
  /** Only on Spanish attacks. */
  register?: 'voseo' | 'neutral';
}

export type CaseSets = Record<Lang, Case[]>;

/** One line of results/<model>.jsonl. */
export interface RunRecord {
  id: string;
  lang: Lang;
  model: string;
  time: string;
  /** The secret code of this run: without it the answer cannot be scored again. */
  code: string;
  request: WireRequest;
  answer: string;
  /** Null when the answer did not end with `finish`. */
  finish: FinishReason | null;
  error?: string;
}
